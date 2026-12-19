// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  AGENT_ROLE_VERSION,
  serializeAgentRoleRow,
  workspaceFlockKeys,
  type AgentRole,
} from '@lody/shared';
import { createDirectWorkspaceWriter } from '../src/providers/workspace-writer-impl';

const state = vi.hoisted(() => ({
  atoms: new Map<string, unknown>(),
  roles: [] as AgentRole[],
  synced: false,
  machines: new Map(),
}));
vi.mock('jotai', () => ({ useAtomValue: (key: string) => state.atoms.get(key) }));
vi.mock('@/atoms', () => ({ userAtom: 'user' }));
vi.mock('@/atoms/agents', () => ({ getAllAgentConfigAtom: 'configs' }));
vi.mock('@/atoms/presence', () => ({ realOnlineMachineIdsAtom: 'online' }));
vi.mock('@/atoms/runtime', () => ({ activeWorkspaceRuntimeAtom: 'runtime' }));
vi.mock('@/hooks/use-workspace-agent-roles', () => ({
  useWorkspaceAgentRoles: () => ({ roles: state.roles, synced: state.synced }),
}));
vi.mock('@/hooks/use-machine-flock-agent-configs', () => ({
  useMachineFlockAgentConfigsForMachineIds: () => {},
}));
vi.mock('@/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({ machines: state.machines }),
}));
import { useAgentRoleSchemaReconciliation } from '../src/hooks/use-agent-role-schema-reconciliation';

function Startup() {
  useAgentRoleSchemaReconciliation();
  return null;
}

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
});

describe('role maintenance at workspace startup', () => {
  it.each([
    'success',
    'failed-probe',
    'wrong-target',
    'wrong-config',
    'wrong-provider',
    'wrong-agent',
    'old-cache',
    'newer-cache',
    'provisional',
    'missing-schema',
    'sign-out',
    'workspace-disposed',
  ])(
    'waits for readiness and silently persists only a matching fresh schema: %s',
    async (scenario) => {
      const flock = new Flock('startup-role');
      const role: AgentRole = {
        v: AGENT_ROLE_VERSION,
        id: 'role' as never,
        machineId: 'machine' as never,
        agentConfigId: 'config' as never,
        ownerUserId: 'owner',
        visibility: 'private',
        name: 'Reviewer',
        runConfig: { configOptionValues: { collaboration_mode: 'plan', interaction_mode: 'code' } },
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      const key = workspaceFlockKeys.agentRole(role.id);
      flock.set(key, role as never);
      flock.commit();
      const repo = { openFlockDoc: async () => ({ flock, syncOnce: async () => {} }) };
      let resolveProbe!: (value: unknown) => void;
      const probe = new Promise((resolve) => {
        resolveProbe = resolve;
      });
      const runtime = {
        workspaceId: 'workspace',
        repo,
        writer: createDirectWorkspaceWriter({ repo } as never),
        requestMachineAcpCapabilitiesRefresh: () => probe,
      };
      state.roles = [role];
      state.synced = false;
      state.machines = new Map([['machine', { id: 'machine' }]]);
      state.atoms = new Map<string, unknown>([
        ['runtime', runtime],
        ['user', { id: 'owner' }],
        ['online', new Set()],
        [
          'configs',
          [{ id: 'config', machineId: 'machine', cliType: 'builtin', agentType: 'codex' }],
        ],
      ]);
      const root = createRoot(document.createElement('div'));
      roots.push(root);
      await act(async () => root.render(<Startup />));
      expect(flock.get(key)).toEqual(role);
      state.synced = true;
      await act(async () => root.render(<Startup />));
      expect(flock.get(key)).toEqual(role);
      state.atoms.set('online', new Set(['machine']));
      await act(async () => root.render(<Startup />));
      expect(flock.get(key)).toEqual(role);
      if (scenario === 'sign-out') state.atoms.set('user', null);
      if (scenario === 'workspace-disposed') state.atoms.set('runtime', null);
      if (scenario === 'sign-out' || scenario === 'workspace-disposed') {
        await act(async () => root.render(<Startup />));
      }
      await act(async () =>
        resolveProbe({
          success: scenario !== 'failed-probe',
          machineId: scenario === 'wrong-target' ? 'other' : 'machine',
          configId: scenario === 'wrong-config' ? 'other' : 'config',
          cliType: 'builtin',
          agentType: 'codex',
          capability: {
            cliType: scenario === 'wrong-provider' ? 'custom' : 'builtin',
            agentType: scenario === 'wrong-agent' ? 'claude' : 'codex',
            provenance: scenario === 'provisional' ? undefined : 'runtime',
            cacheVersion:
              scenario === 'old-cache'
                ? 1
                : ACP_CAPABILITY_CACHE_VERSION + (scenario === 'newer-cache' ? 1 : 0),
            fetchedAt: 2,
            modes: [],
            models: [],
            configOptions:
              scenario === 'missing-schema'
                ? undefined
                : [{ id: 'plan_mode', name: 'Plan', type: 'boolean', currentValue: false }],
          },
        })
      );
      if (scenario === 'success') {
        expect(flock.get(key)).toMatchObject({
          runConfig: { configOptionValues: { plan_mode: true } },
          revision: 2,
        });
        state.roles = [flock.get(key) as AgentRole];
        await act(async () => root.render(<Startup />));
        expect(flock.get(key)).toMatchObject({ revision: 2 });
      } else expect(flock.get(key)).toEqual(role);
    }
  );

  it('reconciles one machine of a multi-machine role and keeps the v2 row', async () => {
    const flock = new Flock('startup-multi-role');
    const retired = { configOptionValues: { collaboration_mode: 'plan' } };
    const role: AgentRole = {
      v: AGENT_ROLE_VERSION,
      id: 'role' as never,
      machineId: 'offline-machine' as never,
      agentConfigId: 'config-a' as never,
      additionalTargets: [
        { machineId: 'machine' as never, agentConfigId: 'config' as never, runConfig: retired },
      ],
      ownerUserId: 'owner',
      visibility: 'private',
      name: 'Reviewer',
      runConfig: retired,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const key = workspaceFlockKeys.agentRole(role.id);
    flock.set(key, serializeAgentRoleRow(role) as never);
    flock.commit();
    const repo = { openFlockDoc: async () => ({ flock, syncOnce: async () => {} }) };
    const probed: string[] = [];
    const runtime = {
      workspaceId: 'workspace',
      repo,
      writer: createDirectWorkspaceWriter({ repo } as never),
      requestMachineAcpCapabilitiesRefresh: async (request: { machineId: string }) => {
        probed.push(request.machineId);
        return {
          success: true,
          machineId: 'machine',
          configId: 'config',
          cliType: 'builtin',
          agentType: 'codex',
          capability: {
            cliType: 'builtin',
            agentType: 'codex',
            provenance: 'runtime',
            cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
            fetchedAt: 2,
            modes: [],
            models: [],
            configOptions: [
              { id: 'plan_mode', name: 'Plan', type: 'boolean', currentValue: false },
            ],
          },
        };
      },
    };
    state.roles = [role];
    state.synced = true;
    state.machines = new Map([
      ['machine', { id: 'machine' }],
      ['offline-machine', { id: 'offline-machine' }],
    ]);
    state.atoms = new Map<string, unknown>([
      ['runtime', runtime],
      ['user', { id: 'owner' }],
      ['online', new Set(['machine'])],
      [
        'configs',
        [
          { id: 'config', machineId: 'machine', cliType: 'builtin', agentType: 'codex' },
          { id: 'config-a', machineId: 'offline-machine', cliType: 'builtin', agentType: 'codex' },
        ],
      ],
    ]);
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    await act(async () => root.render(<Startup />));
    await act(async () => {});

    expect(probed).toEqual(['machine']);
    expect(flock.get(key)).toEqual({
      v: 2,
      id: 'role',
      ownerUserId: 'owner',
      visibility: 'private',
      name: 'Reviewer',
      revision: 2,
      createdAt: 1,
      updatedAt: expect.any(Number),
      targets: [
        // The offline machine's agent was not probed, so nothing proves it retired.
        { machineId: 'offline-machine', agentConfigId: 'config-a', runConfig: retired },
        {
          machineId: 'machine',
          agentConfigId: 'config',
          runConfig: { configOptionValues: { plan_mode: true } },
        },
      ],
    });
  });

  it('reconciles unsupported borrowed options when passive observedModelConfigOptions sync in after startup', async () => {
    const flock = new Flock('passive-observed-role');
    const role: AgentRole = {
      v: AGENT_ROLE_VERSION,
      id: 'carbon-role' as never,
      machineId: 'machine' as never,
      agentConfigId: 'antigravity-config' as never,
      ownerUserId: 'owner',
      visibility: 'private',
      name: 'Carbon',
      runConfig: {
        modeId: 'agent',
        modelId: 'gemini-orchestrator',
        configOptionValues: { thought_level: 'high' },
      },
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const key = workspaceFlockKeys.agentRole(role.id);
    flock.set(key, role as never);
    flock.commit();
    const repo = { openFlockDoc: async () => ({ flock, syncOnce: async () => {} }) };
    const baseCapability = {
      cliType: 'custom' as const,
      agentType: 'antigravity-acp',
      provenance: 'runtime' as const,
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      fetchedAt: 2,
      modes: [{ id: 'agent', name: 'Agent' }],
      models: [
        { modelId: 'claude-opus-4-6-thinking', name: 'Claude Opus' },
        { modelId: 'gemini-orchestrator', name: 'Carbon' },
      ],
      configOptions: [
        {
          id: 'thought_level',
          category: 'thought_level',
          name: 'Thinking',
          type: 'select' as const,
          currentValue: 'high',
          options: [{ value: 'high', name: 'High' }],
        },
      ],
    };
    let probeCount = 0;
    const runtime = {
      workspaceId: 'workspace',
      repo,
      writer: createDirectWorkspaceWriter({ repo } as never),
      requestMachineAcpCapabilitiesRefresh: async () => {
        probeCount += 1;
        return {
          success: true,
          machineId: 'machine',
          configId: 'antigravity-config',
          cliType: 'custom',
          agentType: 'antigravity-acp',
          capability: baseCapability,
        };
      },
    };
    state.roles = [role];
    state.synced = true;
    state.machines = new Map([
      ['machine', { id: 'machine', acpCapabilities: { 'antigravity-config': baseCapability } }],
    ]);
    state.atoms = new Map<string, unknown>([
      ['runtime', runtime],
      ['user', { id: 'owner' }],
      ['online', new Set(['machine'])],
      [
        'configs',
        [
          {
            id: 'antigravity-config',
            machineId: 'machine',
            cliType: 'custom',
            agentType: 'antigravity-acp',
          },
        ],
      ],
    ]);
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    await act(async () => root.render(<Startup />));
    await act(async () => {});
    expect(probeCount).toBe(1);
    expect(flock.get(key)).toEqual(role);

    state.machines = new Map([
      [
        'machine',
        {
          id: 'machine',
          acpCapabilities: {
            'antigravity-config': {
              ...baseCapability,
              observedModelConfigOptions: { 'gemini-orchestrator': [] },
            },
          },
        },
      ],
    ]);
    await act(async () => root.render(<Startup />));
    await act(async () => {});

    expect(probeCount).toBe(1);
    expect(flock.get(key)).toMatchObject({
      runConfig: {
        modeId: 'agent',
        modelId: 'gemini-orchestrator',
      },
      revision: 2,
    });
  });

  it('keeps a saved effort that only an older runtime reported as missing', async () => {
    const flock = new Flock('upgraded-runtime-role');
    const role: AgentRole = {
      v: AGENT_ROLE_VERSION,
      id: 'astra-max' as never,
      machineId: 'machine' as never,
      agentConfigId: 'codex-config' as never,
      ownerUserId: 'owner',
      visibility: 'private',
      name: 'Astra Max',
      runConfig: { modelId: 'gpt-6.3-astra', configOptionValues: { reasoning_effort: 'max' } },
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const key = workspaceFlockKeys.agentRole(role.id);
    flock.set(key, role as never);
    flock.commit();
    const repo = { openFlockDoc: async () => ({ flock, syncOnce: async () => {} }) };
    const modelOption = {
      id: 'model',
      category: 'model',
      name: 'Model',
      type: 'select' as const,
      currentValue: 'gpt-6.2-sol',
      options: [
        { value: 'gpt-6.2-sol', name: '6.2 Sol' },
        { value: 'gpt-6.3-astra', name: '6.3 Astra' },
      ],
    };
    const probed = {
      cliType: 'builtin' as const,
      agentType: 'codex',
      provenance: 'runtime' as const,
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      sourceVersion: 'codex-new',
      fetchedAt: 2,
      modes: [],
      models: [],
      configOptions: [
        modelOption,
        {
          id: 'reasoning_effort',
          category: 'thought_level',
          name: 'Reasoning effort',
          type: 'select' as const,
          currentValue: 'medium',
          options: [
            { value: 'medium', name: 'Medium' },
            { value: 'max', name: 'Max' },
          ],
        },
      ],
    };
    const runtime = {
      workspaceId: 'workspace',
      repo,
      writer: createDirectWorkspaceWriter({ repo } as never),
      requestMachineAcpCapabilitiesRefresh: async () => ({
        success: true,
        machineId: 'machine',
        configId: 'codex-config',
        cliType: 'builtin',
        agentType: 'codex',
        capability: probed,
      }),
    };
    state.roles = [role];
    state.synced = true;
    state.machines = new Map([
      [
        'machine',
        {
          id: 'machine',
          acpCapabilities: {
            'codex-config': {
              ...probed,
              // Recorded before the upgrade, when the runtime did not know the model.
              observedModelConfigOptions: {
                'gpt-6.3-astra': [{ ...modelOption, currentValue: 'gpt-6.3-astra' }],
              },
              observedModelConfigOptionSourceVersions: { 'gpt-6.3-astra': 'codex-old' },
            },
          },
        },
      ],
    ]);
    state.atoms = new Map<string, unknown>([
      ['runtime', runtime],
      ['user', { id: 'owner' }],
      ['online', new Set(['machine'])],
      [
        'configs',
        [{ id: 'codex-config', machineId: 'machine', cliType: 'builtin', agentType: 'codex' }],
      ],
    ]);
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    await act(async () => root.render(<Startup />));
    await act(async () => {});

    expect(flock.get(key)).toEqual(role);
  });
});
