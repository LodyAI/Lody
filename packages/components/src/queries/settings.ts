import { queryOptions } from '@tanstack/react-query';
import {
  mcpConnectionFingerprint,
  type CliApiKeyRecord,
  type DiscoveredGitHostCandidate,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
  type MachineGitHostSummary,
  type MachineId,
  type McpAuthenticationResult,
  type MemoryProviderResponse,
  type WorkspaceMcpServerMeta,
} from '@lody/shared';

import type { WorkspaceRuntime } from '@/atoms/runtime';
import type { LinkedAccountInfo } from '@/components/settings/linked-accounts-list';
import type { McpToolProbe } from '@/components/settings/mcp-row-state';
import { listWebCliApiKeys } from '@/lib/cli-api-key';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { MACHINE_RPC_DEFAULT_STALE_TIME_MS, machineRpcKeys } from '@/lib/query-client';

export interface ElectronAutoLaunchSnapshot {
  supported: boolean;
  enabled: boolean;
  hideWindowOnAutoLaunch: boolean;
}

export interface MachineGitHostsDiscoverResult {
  hosts?: MachineGitHostSummary[];
  discovered: DiscoveredGitHostCandidate[];
}

export type GitHostControlRequester = (
  operation: MachineGitHostControlOperation
) => Promise<MachineGitHostControlResult>;

export const electronIpcQueryKeys = {
  autoLaunch: ['electron-ipc', 'auto-launch'] as const,
  preventSleep: ['electron-ipc', 'prevent-sleep'] as const,
  cliAutoStart: ['electron-ipc', 'cli-auto-start'] as const,
};

export const accountQueryKeys = {
  cliApiKeys: (userId: string) => ['account', userId, 'cli-api-keys'] as const,
  linkedAccounts: (userId: string) => ['account', userId, 'linked-accounts'] as const,
};

export const settingsMachineRpcKeys = {
  memoryProvider: (workspaceId: string, machineId: string, providerId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'memory-provider', providerId] as const,
  mcpAuthStatus: (
    workspaceId: string,
    machineId: string,
    requesterUserId: string,
    serverId: string,
    fingerprint: string
  ) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'mcp-auth-status',
      requesterUserId,
      serverId,
      fingerprint,
    ] as const,
  mcpTools: (
    workspaceId: string,
    machineId: string,
    requesterUserId: string,
    serverId: string,
    fingerprint: string
  ) =>
    [
      ...machineRpcKeys.machine(workspaceId, machineId),
      'mcp-tools',
      requesterUserId,
      serverId,
      fingerprint,
    ] as const,
  gitHosts: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'git-hosts', 'list'] as const,
  gitHostsDiscover: (workspaceId: string, machineId: string) =>
    [...machineRpcKeys.machine(workspaceId, machineId), 'git-hosts', 'discover'] as const,
};

export function electronAutoLaunchQueryOptions(enabled: boolean) {
  const services = typeof window !== 'undefined' ? getIpcServices() : null;
  return queryOptions<ElectronAutoLaunchSnapshot>({
    queryKey: electronIpcQueryKeys.autoLaunch,
    staleTime: 0,
    enabled: Boolean(enabled && services),
    queryFn: async () => {
      const currentServices = getIpcServices();
      if (!currentServices) {
        throw new Error('Electron IPC services unavailable.');
      }
      const result = await currentServices.app.getAutoLaunchStatus();
      return {
        supported: Boolean(result?.supported),
        enabled: Boolean(result?.enabled),
        hideWindowOnAutoLaunch: Boolean(result?.hideWindowOnAutoLaunch),
      };
    },
  });
}

export function electronPreventSleepQueryOptions(enabled: boolean) {
  const services = typeof window !== 'undefined' ? getIpcServices() : null;
  return queryOptions<boolean>({
    queryKey: electronIpcQueryKeys.preventSleep,
    staleTime: 0,
    enabled: Boolean(enabled && services),
    queryFn: async () => {
      const currentServices = getIpcServices();
      if (!currentServices) {
        throw new Error('Electron IPC services unavailable.');
      }
      const result = await currentServices.app.getPreventSleepEnabled();
      return typeof result?.enabled === 'boolean' ? result.enabled : true;
    },
  });
}

export function electronCliAutoStartQueryOptions(enabled: boolean) {
  const services = typeof window !== 'undefined' ? getIpcServices() : null;
  return queryOptions<boolean>({
    queryKey: electronIpcQueryKeys.cliAutoStart,
    staleTime: 0,
    enabled: Boolean(enabled && services),
    queryFn: async () => {
      const currentServices = getIpcServices();
      if (!currentServices) {
        throw new Error('Electron IPC services unavailable.');
      }
      const result = await currentServices.cli.getAutoStartEnabled();
      return typeof result?.enabled === 'boolean' ? result.enabled : true;
    },
  });
}

export function cliApiKeysQueryOptions(args: {
  userId: string | null;
  authBaseUrl: string | undefined;
  sessionToken: string | null;
  enabled?: boolean;
}) {
  const { userId, authBaseUrl, sessionToken, enabled = true } = args;
  return queryOptions<CliApiKeyRecord[]>({
    queryKey: accountQueryKeys.cliApiKeys(userId ?? ''),
    staleTime: 60_000,
    enabled: Boolean(enabled && userId && authBaseUrl && sessionToken),
    queryFn: async () => {
      if (!authBaseUrl || !sessionToken) {
        throw new Error('CLI API keys unavailable.');
      }
      const result = await listWebCliApiKeys({ authBaseUrl, sessionToken });
      if (!result.ok) {
        throw new Error(result.error);
      }
      return result.records;
    },
  });
}

type RawLinkedAccount = {
  id: string;
  providerId: string;
  accountId: string;
  createdAt?: Date | string | null;
};

export function linkedAccountsQueryOptions(args: {
  userId: string | null;
  listAccounts?: () => Promise<
    { data?: RawLinkedAccount[] | null; error?: { message?: string } | null } | null | undefined
  >;
  enabled?: boolean;
}) {
  const { userId, listAccounts, enabled = true } = args;
  return queryOptions<LinkedAccountInfo[]>({
    queryKey: accountQueryKeys.linkedAccounts(userId ?? ''),
    staleTime: 60_000,
    enabled: Boolean(enabled && userId && typeof listAccounts === 'function'),
    queryFn: async () => {
      if (typeof listAccounts !== 'function') {
        throw new Error('Linked accounts unavailable.');
      }
      const result = await listAccounts();
      if (result?.error) {
        throw new Error(result.error.message || 'Failed to load linked accounts.');
      }
      const accounts = Array.isArray(result?.data) ? result.data : [];
      return accounts.map((account) => ({
        id: account.id,
        providerId: account.providerId,
        accountId: account.accountId,
        createdAt: account.createdAt ?? null,
      }));
    },
  });
}

export function memoryProviderQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  providerId: string;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, providerId, enabled } = args;
  return queryOptions<MemoryProviderResponse>({
    queryKey: settingsMachineRpcKeys.memoryProvider(workspaceId, machineId ?? '', providerId),
    staleTime: MACHINE_RPC_DEFAULT_STALE_TIME_MS,
    enabled: Boolean(enabled && runtime && machineId),
    queryFn: async () => {
      if (!runtime || !machineId) {
        throw new Error('Memory provider unavailable');
      }
      return await runtime.requestMemoryProvider(machineId, {
        action: 'list',
        providerId,
      });
    },
  });
}

export function mcpAuthStatusQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  requesterUserId: string | undefined;
  server: WorkspaceMcpServerMeta;
  enabled: boolean;
}) {
  const { runtime, workspaceId, machineId, requesterUserId, server, enabled } = args;
  const fingerprint = mcpConnectionFingerprint(server.connection);
  return queryOptions<McpAuthenticationResult>({
    queryKey: settingsMachineRpcKeys.mcpAuthStatus(
      workspaceId,
      machineId ?? '',
      requesterUserId ?? '',
      server.id,
      fingerprint
    ),
    staleTime: MACHINE_RPC_DEFAULT_STALE_TIME_MS,
    enabled: Boolean(enabled && runtime && machineId && requesterUserId),
    queryFn: async () => {
      if (!runtime || !machineId || !requesterUserId) {
        throw new Error('This machine is not connected.');
      }
      return await runtime.requestLocalMcpAuthentication(machineId, {
        requesterUserId,
        action: 'status',
        server,
      });
    },
  });
}

export function mcpToolsQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId | null;
  requesterUserId: string | undefined;
  server: WorkspaceMcpServerMeta;
  enabled?: boolean;
}) {
  const { runtime, workspaceId, machineId, requesterUserId, server, enabled = false } = args;
  const fingerprint = mcpConnectionFingerprint(server.connection);
  return queryOptions<McpToolProbe>({
    queryKey: settingsMachineRpcKeys.mcpTools(
      workspaceId,
      machineId ?? '',
      requesterUserId ?? '',
      server.id,
      fingerprint
    ),
    staleTime: MACHINE_RPC_DEFAULT_STALE_TIME_MS,
    enabled: Boolean(enabled && runtime && machineId && server.connection),
    queryFn: async () => {
      if (!runtime || !machineId || !server.connection) {
        throw new Error('This machine is not connected.');
      }
      const { tools } = await runtime.requestLocalMcpTools(machineId, server, requesterUserId);
      return { status: 'success', tools };
    },
  });
}

export function gitHostsQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId;
  enabled: boolean;
  requestGitHost?: GitHostControlRequester;
  errorFallback?: string;
  probe?: boolean;
  forceRefresh?: boolean;
}) {
  const {
    runtime,
    workspaceId,
    machineId,
    enabled,
    requestGitHost,
    errorFallback = 'Failed to load Git hosts.',
    probe = true,
    forceRefresh,
  } = args;
  return queryOptions<MachineGitHostSummary[]>({
    queryKey: settingsMachineRpcKeys.gitHosts(workspaceId, machineId),
    staleTime: MACHINE_RPC_DEFAULT_STALE_TIME_MS,
    enabled: Boolean(enabled && runtime),
    queryFn: async () => {
      if (!runtime) {
        throw new Error(errorFallback);
      }
      const operation: MachineGitHostControlOperation = {
        action: 'list',
        ...(probe ? { probe: true } : {}),
        ...(forceRefresh ? { forceRefresh: true } : {}),
      };
      const result = requestGitHost
        ? await requestGitHost(operation)
        : await runtime.requestMachineGitHostControl(machineId, operation);
      if (!result.ok) {
        throw new Error(result.error || errorFallback);
      }
      return result.hosts ?? [];
    },
  });
}

export function gitHostsDiscoverQueryOptions(args: {
  runtime: WorkspaceRuntime | null;
  workspaceId: string;
  machineId: MachineId;
  enabled: boolean;
  requestGitHost?: GitHostControlRequester;
  includeHosts?: boolean;
}) {
  const { runtime, workspaceId, machineId, enabled, requestGitHost, includeHosts = true } = args;
  return queryOptions<MachineGitHostsDiscoverResult>({
    queryKey: settingsMachineRpcKeys.gitHostsDiscover(workspaceId, machineId),
    staleTime: MACHINE_RPC_DEFAULT_STALE_TIME_MS,
    enabled: Boolean(enabled && runtime),
    queryFn: async () => {
      if (!runtime) {
        throw new Error('Failed to discover Git hosts.');
      }
      const operation: MachineGitHostControlOperation = {
        action: 'discover',
        probe: true,
      };
      const result = requestGitHost
        ? await requestGitHost(operation)
        : await runtime.requestMachineGitHostControl(machineId, operation);
      if (!result.ok) {
        throw new Error(result.error || 'Failed to discover Git hosts.');
      }
      return {
        ...(includeHosts && result.hosts ? { hosts: result.hosts } : {}),
        discovered: result.discovered ?? [],
      };
    },
  });
}
