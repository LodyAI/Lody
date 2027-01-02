import { createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getMachineRoomId,
  type AgentConfigControlOperation,
  type AgentConfigControlResult,
  type AgentConfigDraft,
  type MachineId,
  type MachineMeta,
  type WorkspaceId,
} from '@lody/shared';
import {
  receiveMagpieImportAtom,
  importMagpieProvidersAtom,
  pendingMagpieImportAtom,
} from '../src/atoms/magpie-import';
import { localProbeResultAtom, localCliStartingAtom } from '../src/atoms/local-probe';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { runtimeAtom, type WorkspaceRuntime } from '../src/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '../src/atoms/workspace-context';

const machineId = 'local-machine' as MachineId;
const gateway = 'http://127.0.0.1:3425';
const link = `lody://provider/import?v=1&data=${Buffer.from(
  JSON.stringify({
    kind: 'custom',
    id: 'magpie',
    name: 'Magpie',
    auth: { method: 'apiKey', apiKey: 'magpie-lody' },
    endpoints: [
      {
        protocol: 'anthropic-messages',
        baseUrl: gateway,
        targets: ['claude-code'],
        modelsUrl: `${gateway}/v1/models`,
      },
      {
        protocol: 'openai-responses',
        baseUrl: `${gateway}/v1`,
        targets: ['codex'],
        modelsUrl: `${gateway}/v1/models`,
      },
      {
        protocol: 'openai-chat',
        baseUrl: `${gateway}/v1`,
        targets: ['pi', 'dsh', 'kimi-code', 'grok', 'bub'],
        modelsUrl: `${gateway}/v1/models`,
      },
    ],
  })
).toString('base64url')}`;
function fixture() {
  vi.stubGlobal('window', { __LODY_ELECTRON__: true });
  const store = createStore();
  const workspaceId = 'magpie-workspace' as WorkspaceId;
  const saved: AgentConfigDraft[] = [];
  const askedMachines = new Set<string>();
  let failDsh = false;
  const runtime = {
    workspaceId,
    workspaceSlug: 'magpie-workspace',
    requestMachineAgentConfig: async (
      target: MachineId,
      operation: AgentConfigControlOperation
    ): Promise<AgentConfigControlResult> => {
      askedMachines.add(target);
      if (operation.action === 'save') {
        if (failDsh && operation.config.name.startsWith('DSH'))
          return { ok: false, code: 'unavailable', error: 'Synthetic disk failure' };
        saved.push(operation.config);
      }
      return operation.action === 'list'
        ? {
            ok: true,
            configs: saved.map(({ env, ...config }) => ({
              ...config,
              revision: 1,
              env: Object.fromEntries(Object.keys(env).map((name) => [name, { set: true }])),
            })),
          }
        : { ok: true };
    },
  } as unknown as WorkspaceRuntime;
  store.set(runtimeAtom, runtime);
  store.set(currentWorkspaceIdAtom, workspaceId);
  store.set(currentWorkspaceSlugAtom, 'magpie-workspace');
  store.set(localProbeResultAtom, { ok: true, machineId });
  store.set(localCliStartingAtom, false);
  store.set(machineMetaCacheAtom, {
    [getMachineRoomId(machineId)]: {
      id: machineId,
      name: 'Local',
      protocolCapabilities: {
        magpieImport: 1,
        providerSetup: 1,
        builtinPi: 1,
        sorbetProviders: 5,
      },
    } as MachineMeta,
  });
  return {
    store,
    saved,
    askedMachines,
    setFailDsh: (fail: boolean) => {
      failDsh = fail;
    },
  };
}
afterEach(() => vi.unstubAllGlobals());
describe('confirmed local Magpie import', () => {
  it('stages without writes and persists only checked providers on the local machine', async () => {
    const { store, saved, askedMachines } = fixture();
    store.set(receiveMagpieImportAtom, link);
    expect(saved).toEqual([]);
    await store.set(importMagpieProvidersAtom, {
      requestId: store.get(pendingMagpieImportAtom)!.id,
      targets: ['codex', 'dsh'],
    });
    expect(saved.map((config) => config.name)).toEqual(['Codex-magpie', 'DSH-magpie']);
    expect([...askedMachines]).toEqual([machineId]);
    expect(store.get(pendingMagpieImportAtom)).toBeNull();
  });
  it('rejects confirmation for a replaced request without writing', async () => {
    const { store, saved } = fixture();
    store.set(receiveMagpieImportAtom, link);
    const requestId = store.get(pendingMagpieImportAtom)!.id;
    store.set(receiveMagpieImportAtom, link);
    await expect(
      store.set(importMagpieProvidersAtom, { requestId, targets: ['codex'] })
    ).rejects.toThrow();
    expect(saved).toEqual([]);
    expect(store.get(pendingMagpieImportAtom)?.id).not.toBe(requestId);
  });
  it('preserves successful partial writes and makes retry/reopening idempotent', async () => {
    const f = fixture();
    f.store.set(receiveMagpieImportAtom, link);
    f.setFailDsh(true);
    await expect(
      f.store.set(importMagpieProvidersAtom, {
        requestId: f.store.get(pendingMagpieImportAtom)!.id,
        targets: ['claude', 'dsh'],
      })
    ).rejects.toThrow('disk failure');
    expect(f.saved.map((config) => config.name)).toEqual(['Claude-magpie']);
    expect(f.store.get(pendingMagpieImportAtom)).not.toBeNull();
    f.setFailDsh(false);
    await f.store.set(importMagpieProvidersAtom, {
      requestId: f.store.get(pendingMagpieImportAtom)!.id,
      targets: ['claude', 'dsh'],
    });
    f.store.set(receiveMagpieImportAtom, link);
    await f.store.set(importMagpieProvidersAtom, {
      requestId: f.store.get(pendingMagpieImportAtom)!.id,
      targets: ['claude', 'dsh'],
    });
    expect(f.saved.map((config) => config.name)).toEqual(['Claude-magpie', 'DSH-magpie']);
  });
  it('refuses a missing local machine or unsupported daemon without writing', async () => {
    const f = fixture();
    f.store.set(receiveMagpieImportAtom, link);
    f.store.set(localProbeResultAtom, null);
    await expect(
      f.store.set(importMagpieProvidersAtom, {
        requestId: f.store.get(pendingMagpieImportAtom)!.id,
        targets: ['pi'],
      })
    ).rejects.toThrow();
    f.store.set(localProbeResultAtom, { ok: true, machineId });
    f.store.set(machineMetaCacheAtom, {});
    await expect(
      f.store.set(importMagpieProvidersAtom, {
        requestId: f.store.get(pendingMagpieImportAtom)!.id,
        targets: ['pi'],
      })
    ).rejects.toThrow();
    expect(f.saved).toEqual([]);
  });
  it('rejects unoffered/duplicate selections and Pi without its host capability', async () => {
    const f = fixture();
    f.store.set(receiveMagpieImportAtom, link);
    await expect(
      f.store.set(importMagpieProvidersAtom, {
        requestId: f.store.get(pendingMagpieImportAtom)!.id,
        targets: ['claude', 'claude'],
      })
    ).rejects.toThrow();
    await expect(
      f.store.set(importMagpieProvidersAtom, {
        requestId: f.store.get(pendingMagpieImportAtom)!.id,
        targets: [],
      })
    ).rejects.toThrow();
    f.store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        protocolCapabilities: { magpieImport: 1, providerSetup: 1 },
      } as MachineMeta,
    });
    await expect(
      f.store.set(importMagpieProvidersAtom, {
        requestId: f.store.get(pendingMagpieImportAtom)!.id,
        targets: ['pi'],
      })
    ).rejects.toThrow('does not support Pi');
    expect(f.saved).toEqual([]);
  });
  it('creates or reuses Lody Agent (sorbet) and configures its loopback Magpie custom gateway idempotently', async () => {
    const sorbetLink = `lody://provider/import?v=1&data=${Buffer.from(
      JSON.stringify({
        kind: 'custom',
        id: 'magpie',
        name: 'Magpie',
        auth: { method: 'apiKey', apiKey: 'magpie-lody' },
        endpoints: [
          {
            protocol: 'openai-chat',
            baseUrl: `${gateway}/v1`,
            targets: ['sorbet', 'pi'],
            modelsUrl: `${gateway}/v1/models`,
          },
        ],
      })
    ).toString('base64url')}`;
    const f = fixture();
    const sorbetCustomProviders: Array<{
      id: string;
      name: string;
      protocol: string;
      baseUrl: string;
      authMode?: string;
      presetId?: string;
      models: Array<{ id: string; name?: string }>;
    }> = [];
    const refreshedProviderIds: string[] = [];
    const runtime = f.store.get(runtimeAtom) as unknown as Record<string, unknown>;
    runtime.requestLocalSorbetProviders = vi.fn(
      async (_mid: MachineId, req: { method: string; params: Record<string, unknown> }) => {
        if (req.method === 'sorbet/providers-list') {
          return { type: 'sorbet/providers-list', providers: [...sorbetCustomProviders] };
        }
        if (req.method === 'sorbet/providers-create') {
          const created = {
            id: `sorbet-magpie-${sorbetCustomProviders.length + 1}`,
            ...(req.params.provider as Omit<(typeof sorbetCustomProviders)[number], 'id'>),
          };
          sorbetCustomProviders.push(created);
          return { type: 'sorbet/providers-create', provider: created };
        }
        if (req.method === 'sorbet/providers-refresh') {
          refreshedProviderIds.push(String(req.params.providerId));
          return { type: 'sorbet/providers-refresh' };
        }
        throw new Error(`Unexpected Sorbet method: ${req.method}`);
      }
    );

    f.store.set(receiveMagpieImportAtom, sorbetLink);
    f.store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Local',
        protocolCapabilities: {
          magpieImport: 1,
          providerSetup: 1,
          builtinPi: 1,
          sorbetProviders: 4,
        },
      } as MachineMeta,
    });
    await expect(
      f.store.set(importMagpieProvidersAtom, {
        requestId: f.store.get(pendingMagpieImportAtom)!.id,
        targets: ['sorbet'],
      })
    ).rejects.toThrow('Lody Agent');
    expect(f.saved).toEqual([]);

    f.store.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'Local',
        protocolCapabilities: {
          magpieImport: 1,
          providerSetup: 1,
          builtinPi: 1,
          sorbetProviders: 5,
        },
      } as MachineMeta,
    });
    await f.store.set(importMagpieProvidersAtom, {
      requestId: f.store.get(pendingMagpieImportAtom)!.id,
      targets: ['sorbet'],
    });

    expect(f.saved).toHaveLength(1);
    expect(f.saved[0]).toMatchObject({
      name: 'Lody Agent',
      cliType: 'builtin',
      agentType: 'sorbet',
      env: {},
    });
    expect(sorbetCustomProviders).toEqual([
      {
        id: 'sorbet-magpie-1',
        name: 'Magpie',
        protocol: 'openai-completions',
        baseUrl: `${gateway}/v1`,
        authMode: 'api_key',
        presetId: 'magpie',
        models: [],
      },
    ]);

    // Repeat import reuses both the existing Lody Agent config and the existing Sorbet custom gateway.
    f.store.set(receiveMagpieImportAtom, sorbetLink);
    await f.store.set(importMagpieProvidersAtom, {
      requestId: f.store.get(pendingMagpieImportAtom)!.id,
      targets: ['sorbet'],
    });
    expect(f.saved).toHaveLength(1);
    expect(sorbetCustomProviders).toHaveLength(1);
    expect(refreshedProviderIds).toEqual(['sorbet-magpie-1']);
  });
});
