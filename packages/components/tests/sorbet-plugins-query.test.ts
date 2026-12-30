import { describe, expect, it, vi } from 'vitest';
import type {
  SorbetPluginScanResult,
  SorbetPluginScanSource,
  SorbetScannedPluginEntry,
} from '@lody/shared/local-machine-rpc';
import {
  applySorbetPluginsMutation,
  mergeSorbetPluginScans,
  sorbetPluginsScanQueryOptions,
} from '../src/queries/sorbet';

function source(
  id: string,
  kind: SorbetPluginScanSource['kind'],
  path: string,
  ecosystem: SorbetPluginScanSource['ecosystem'] = kind === 'primary' ? 'sorbet' : 'pi'
): SorbetPluginScanSource {
  const prefix =
    kind === 'primary' ? 'directory:' : kind === 'pi-user' ? 'pi:user:' : 'pi:workspace:';
  return {
    id,
    kind,
    ecosystem,
    entryPrefix: prefix,
    path,
    canonicalPath: path,
    enabled: true,
    exists: true,
  };
}

function entry(
  overrides: Partial<SorbetScannedPluginEntry> &
    Pick<SorbetScannedPluginEntry, 'entryId' | 'sourceId' | 'name' | 'path'>
): SorbetScannedPluginEntry {
  return {
    ecosystem: 'pi',
    format: 'pi-package',
    version: '1.0.0',
    entrypoints: ['index.ts'],
    skillDirectories: [],
    hasLocalNodeModules: false,
    effectiveEnabled: false,
    status: 'ready',
    diagnostics: [],
    ...overrides,
  };
}

function report(overrides: Partial<SorbetPluginScanResult> = {}): SorbetPluginScanResult {
  return {
    dataDirectory: '/home/user/.lody/sorbet',
    config: { discovery: { piUser: true, piWorkspace: true } },
    sources: [],
    entries: [],
    diagnostics: [],
    ...overrides,
  };
}

describe('Sorbet plugin scan view', () => {
  it('merges per-workspace scans keeping shared entries once and workspace entries per folder', () => {
    const sharedDiagnostic = {
      severity: 'warning' as const,
      code: 'primary_unreadable',
      message: 'A primary source could not be read',
      sourceId: 'primary',
    };
    const primaryEntry = entry({
      entryId: 'directory:local',
      sourceId: 'primary',
      ecosystem: 'sorbet',
      format: 'sorbet-directory',
      name: 'local',
      path: '/home/user/.lody/sorbet/plugins/local',
    });
    const userEntry = entry({
      entryId: 'pi:user:helper',
      sourceId: 'pi-user',
      name: 'helper',
      path: '/home/user/.pi/agent/extensions/helper',
    });
    const workspaceEntries = (workspace: string, name: string): SorbetScannedPluginEntry[] => [
      entry({
        entryId: 'pi:workspace:same',
        sourceId: 'pi-workspace',
        name,
        path: `${workspace}/.pi/extensions/same`,
      }),
    ];
    const reports: SorbetPluginScanResult[] = [
      report({
        workspace: '/repo-a',
        sources: [
          source('primary', 'primary', '/home/user/.lody/sorbet/plugins'),
          source('pi-user', 'pi-user', '/home/user/.pi/agent/extensions'),
          source('pi-workspace', 'pi-workspace', '/repo-a/.pi/extensions'),
        ],
        entries: [primaryEntry, userEntry, ...workspaceEntries('/repo-a', 'same-a')],
        diagnostics: [sharedDiagnostic],
      }),
      report({
        workspace: '/repo-b',
        sources: [
          source('primary', 'primary', '/home/user/.lody/sorbet/plugins'),
          source('pi-user', 'pi-user', '/home/user/.pi/agent/extensions'),
          source('pi-workspace', 'pi-workspace', '/repo-b/.pi/extensions'),
        ],
        entries: [primaryEntry, userEntry, ...workspaceEntries('/repo-b', 'same-b')],
        diagnostics: [sharedDiagnostic],
      }),
    ];

    const merged = mergeSorbetPluginScans(reports);
    expect(merged.workspace).toBeUndefined();
    expect(merged.sources.map((item) => item.canonicalPath)).toEqual([
      '/home/user/.lody/sorbet/plugins',
      '/home/user/.pi/agent/extensions',
      '/repo-a/.pi/extensions',
      '/repo-b/.pi/extensions',
    ]);
    expect(merged.entries.map((item) => item.path)).toEqual([
      '/home/user/.lody/sorbet/plugins/local',
      '/home/user/.pi/agent/extensions/helper',
      '/repo-a/.pi/extensions/same',
      '/repo-b/.pi/extensions/same',
    ]);
    expect(merged.entries.map((item) => item.workspace)).toEqual([
      undefined,
      undefined,
      '/repo-a',
      '/repo-b',
    ]);
    expect(merged.entries.map((item) => item.name)).toEqual([
      'local',
      'helper',
      'same-a',
      'same-b',
    ]);
    expect(merged.diagnostics).toEqual([sharedDiagnostic]);

    const single = mergeSorbetPluginScans([reports[0]!]);
    expect(single.workspace).toBe('/repo-a');
    expect(single.entries.find((item) => item.entryId === 'pi:workspace:same')?.workspace).toBe(
      '/repo-a'
    );
  });

  it('overlays workspace-scoped configuration without touching other folders or invalid entries', () => {
    const base = mergeSorbetPluginScans([
      report({
        workspace: '/repo-a',
        sources: [
          source('primary', 'primary', '/home/user/.lody/sorbet/plugins'),
          source('pi-user', 'pi-user', '/home/user/.pi/agent/extensions'),
          source('pi-workspace', 'pi-workspace', '/repo-a/.pi/extensions'),
        ],
        entries: [
          entry({
            entryId: 'pi:user:helper',
            sourceId: 'pi-user',
            name: 'helper',
            path: '/home/user/.pi/agent/extensions/helper',
          }),
          entry({
            entryId: 'pi:user:broken',
            sourceId: 'pi-user',
            name: 'broken',
            path: '/home/user/.pi/agent/extensions/broken',
            status: 'invalid',
          }),
          entry({
            entryId: 'pi:workspace:tui-ext',
            sourceId: 'pi-workspace',
            name: 'tui-ext',
            path: '/repo-a/.pi/extensions/tui-ext',
            status: 'degraded',
          }),
        ],
      }),
    ]);

    const configured = applySorbetPluginsMutation(base, {
      kind: 'configure-entry',
      input: { entryId: 'pi:workspace:tui-ext', workspace: '/repo-a', enabled: true },
    });
    expect(configured.config.workspaces).toEqual({
      '/repo-a': { entries: { 'pi:workspace:tui-ext': { enabled: true } } },
    });
    const workspaceEntry = configured.entries.find(
      (item) => item.entryId === 'pi:workspace:tui-ext'
    );
    expect(workspaceEntry?.configuredEnabled).toBe(true);
    expect(workspaceEntry?.effectiveEnabled).toBe(true);
    expect(
      configured.entries.find((item) => item.entryId === 'pi:user:helper')?.effectiveEnabled
    ).toBe(false);

    const invalidEnabled = applySorbetPluginsMutation(base, {
      kind: 'configure-entry',
      input: { entryId: 'pi:user:broken', enabled: true },
    });
    const broken = invalidEnabled.entries.find((item) => item.entryId === 'pi:user:broken');
    expect(broken?.configuredEnabled).toBe(true);
    expect(broken?.effectiveEnabled).toBe(false);

    const discoveryOff = applySorbetPluginsMutation(base, {
      kind: 'update-config',
      patch: { discovery: { piUser: false, piWorkspace: true } },
    });
    expect(
      discoveryOff.entries.find((item) => item.entryId === 'pi:workspace:tui-ext')?.effectiveEnabled
    ).toBe(false);
    expect(discoveryOff.sources.find((item) => item.kind === 'pi-user')?.enabled).toBe(false);
  });

  it('scans every local workspace folder with the compatibility opt-in only when requested', async () => {
    const requests: Array<{ method: string; params: unknown }> = [];
    const requestLocalSorbetPlugins = vi.fn(
      async (_machineId: string, request: { method: string; params: Record<string, unknown> }) => {
        requests.push(request);
        const workspace =
          typeof request.params.workspace === 'string' ? request.params.workspace : undefined;
        return {
          type: 'sorbet/plugins-scan' as const,
          scan: report({
            ...(workspace === undefined ? {} : { workspace }),
            sources:
              workspace === undefined
                ? [source('primary', 'primary', '/home/user/.lody/sorbet/plugins')]
                : [source('pi-workspace', 'pi-workspace', `${workspace}/.pi/extensions`)],
          }),
        };
      }
    );
    const runtime = { requestLocalSorbetPlugins } as never;

    const options = sorbetPluginsScanQueryOptions({
      runtime,
      workspaceId: 'ws',
      machineId: 'machine' as never,
      enabled: true,
      workspaces: ['/repo-a', '/repo-b'],
      includeCompatibility: true,
    });
    const merged = await options.queryFn!({} as never);
    expect(requests).toEqual([
      {
        method: 'sorbet/plugins-scan',
        params: { workspace: '/repo-a', includeCompatibility: true },
      },
      {
        method: 'sorbet/plugins-scan',
        params: { workspace: '/repo-b', includeCompatibility: true },
      },
    ]);
    expect(merged.sources.map((item) => item.canonicalPath)).toEqual([
      '/repo-a/.pi/extensions',
      '/repo-b/.pi/extensions',
    ]);

    requests.length = 0;
    const legacy = sorbetPluginsScanQueryOptions({
      runtime,
      workspaceId: 'ws',
      machineId: 'machine' as never,
      enabled: true,
      workspaces: [],
      includeCompatibility: false,
    });
    await legacy.queryFn!({} as never);
    expect(requests).toEqual([{ method: 'sorbet/plugins-scan', params: {} }]);
  });
});
