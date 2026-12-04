import {
  normalizeUserGitHostUrl,
  type GitHostConnectionTestResult,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
} from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import type { LocalProjectDiscoveryHint } from './discovery';
import { getDefaultGitHostService, type GitHostService } from './index';
import type { GitLabConnectionTestResult } from './gitlab-client';

function toRpcTestResult(result: GitLabConnectionTestResult): GitHostConnectionTestResult {
  return {
    ok: result.status === 'connected',
    status: result.status,
    ...(result.account ? { account: result.account } : {}),
    ...(result.serverVersion ? { serverVersion: result.serverVersion } : {}),
    ...(result.graphqlSupported !== undefined ? { graphqlSupported: result.graphqlSupported } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

export type MachineGitHostControlContext = {
  listLocalProjects?: () => Promise<LocalProjectDiscoveryHint[]>;
};

/**
 * Execute a validated `machine/git-host-control` operation against the
 * machine-local `GitHostService`. Tokens are write-only and never echoed.
 */
export async function handleMachineGitHostControl(
  operation: MachineGitHostControlOperation,
  service: GitHostService = getDefaultGitHostService(),
  context?: MachineGitHostControlContext
): Promise<MachineGitHostControlResult> {
  try {
    switch (operation.action) {
      case 'list': {
        const hosts = await service.listSummaries({
          probe: operation.probe,
          forceRefreshDiscovery: operation.forceRefresh,
        });
        return {
          type: 'machine/git-host-control',
          ok: true,
          hosts,
        };
      }
      case 'discover': {
        const localProjects = (await context?.listLocalProjects?.().catch(() => [])) ?? [];
        const [discovered, hosts] = await Promise.all([
          service.discoverHosts({
            localProjects,
            probe: operation.probe,
          }),
          service.listSummaries(),
        ]);
        return {
          type: 'machine/git-host-control',
          ok: true,
          discovered,
          hosts,
        };
      }
      case 'upsert': {
        const normalizedUrl = normalizeUserGitHostUrl(operation.input.baseUrl);
        if (!normalizedUrl) {
          return {
            type: 'machine/git-host-control',
            ok: false,
            error: `Invalid Git host URL: ${operation.input.baseUrl}`,
          };
        }
        const host = await service.upsertInstance({
          kind: operation.input.kind ?? 'gitlab',
          baseUrl: normalizedUrl,
          ...(operation.input.displayName !== undefined
            ? { displayName: operation.input.displayName }
            : {}),
          ...(operation.input.sshHosts !== undefined ? { sshHosts: operation.input.sshHosts } : {}),
          ...(operation.input.authMode !== undefined ? { authMode: operation.input.authMode } : {}),
          ...(operation.input.envVar !== undefined ? { envVar: operation.input.envVar } : {}),
          ...(operation.input.tls !== undefined ? { tls: operation.input.tls } : {}),
          ...(operation.input.token !== undefined ? { token: operation.input.token } : {}),
        });
        const hosts = await service.listSummaries();
        return {
          type: 'machine/git-host-control',
          ok: true,
          host,
          hosts,
        };
      }
      case 'remove': {
        const removed = service.removeInstance(operation.instanceId);
        const hosts = await service.listSummaries();
        return {
          type: 'machine/git-host-control',
          ok: true,
          removed,
          hosts,
        };
      }
      case 'test': {
        if (operation.input) {
          const normalizedUrl = normalizeUserGitHostUrl(operation.input.baseUrl);
          if (!normalizedUrl) {
            return {
              type: 'machine/git-host-control',
              ok: false,
              error: `Invalid Git host URL: ${operation.input.baseUrl}`,
            };
          }
          const result = await service.testConnectionInput({
            kind: operation.input.kind ?? 'gitlab',
            baseUrl: normalizedUrl,
            ...(operation.input.displayName !== undefined
              ? { displayName: operation.input.displayName }
              : {}),
            ...(operation.input.sshHosts !== undefined
              ? { sshHosts: operation.input.sshHosts }
              : {}),
            ...(operation.input.authMode !== undefined
              ? { authMode: operation.input.authMode }
              : {}),
            ...(operation.input.envVar !== undefined ? { envVar: operation.input.envVar } : {}),
            ...(operation.input.tls !== undefined ? { tls: operation.input.tls } : {}),
            ...(operation.input.token !== undefined ? { token: operation.input.token } : {}),
          });
          return {
            type: 'machine/git-host-control',
            ok: true,
            testResult: toRpcTestResult(result),
          };
        }
        if (operation.instanceId) {
          const entry =
            service.store.findById(operation.instanceId) ??
            (() => {
              const url = normalizeUserGitHostUrl(operation.instanceId);
              return url ? service.store.findByBaseUrl('gitlab', url) : null;
            })();
          if (!entry) {
            return {
              type: 'machine/git-host-control',
              ok: false,
              error: `Git host instance not found: ${operation.instanceId}`,
            };
          }
          const result = await service.probeInstance(entry.config);
          const hosts = await service.listSummaries();
          return {
            type: 'machine/git-host-control',
            ok: true,
            testResult: toRpcTestResult(result),
            hosts,
          };
        }
        return {
          type: 'machine/git-host-control',
          ok: false,
          error: 'Either instanceId or input is required to test a Git host connection.',
        };
      }
    }
  } catch (error) {
    return {
      type: 'machine/git-host-control',
      ok: false,
      error: formatErrorMessage(error),
    };
  }
}
