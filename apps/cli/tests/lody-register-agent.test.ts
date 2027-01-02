import { registerTestExtension } from './internal-extension-fixture';
import { mkdirSync, writeFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import {
  ACP_CAPABILITY_CACHE_VERSION,
  writeAgentConfigToFlock,
  getAgentConfigRoomId,
  type AgentConfigId,
  type MachineFlockWritableFlock,
  type MachineId,
} from '@lody/shared';
import { MachineAgentStore } from '../src/lib/machine-agent-store';
import { getAcpCapabilitySourceVersion } from '../src/agent/setting';
import { LoroDocumentManager } from '../src/lib/loro/doc';
import * as encryptedWorkspace from '../src/lib/e2ee/workspace-legacy';
import type { MachineRuntimeOptions } from '../src/lib/machine-runtime';
import { createTestCloudPort } from './test-cloud-port';
import type { Logger } from '../src/utils/logger';

const mocks = vi.hoisted(() => ({
  runtimeOptions: [] as unknown[],
  initializeRuntime: vi.fn(async () => {}),
  cleanupRuntime: vi.fn(async () => {}),
  attachRemoteBridge: vi.fn(async () => {}),
  fetchAcpCapabilities: vi.fn(async () => ({
    modes: [],
    models: [],
    configOptions: [],
    availableCommands: [],
  })),
}));

vi.mock('@/pkg', () => ({
  // Both named (instrument.ts) and default (analytics poster / lody-fleet) importers
  // resolve to this file, so the mock must expose both shapes.
  name: 'lody',
  version: '0.0.0-test',
  default: {
    name: 'lody',
    version: '0.0.0-test',
  },
}));

vi.mock('@/lib/machine-runtime', () => ({
  MachineRuntime: class MockMachineRuntime {
    constructor(options: unknown) {
      mocks.runtimeOptions.push(options);
    }
    initialize = mocks.initializeRuntime;
    cleanup = mocks.cleanupRuntime;
    attachRemoteBridge = mocks.attachRemoteBridge;
    dispatchLocalMessageForResponse = vi.fn(async () => []);
    getActiveSessionCount = vi.fn(() => 0);
  },
}));

vi.mock('@/agent/acp-capabilities', () => ({
  fetchAcpCapabilities: mocks.fetchAcpCapabilities,
}));

const createSilentLogger = (): Logger => ({
  info: () => {},
  warn: () => {},
  error: () => {},
  success: () => {},
  debug: () => {},
  trace: () => {},
  setLevel: () => {},
  child: () => createSilentLogger(),
  close: async () => {},
});

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const builtinCodexSourceVersion = getAcpCapabilitySourceVersion({
  cliType: 'builtin',
  agentType: 'codex',
});

describe('Lody.registerAgent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.runtimeOptions.length = 0;
    mocks.fetchAcpCapabilities.mockResolvedValue({
      modes: [],
      models: [],
      configOptions: [],
      availableCommands: [],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts builtin registration only after the remote bridge is authorized', async () => {
    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        builtinAgentConfigCliTypes: ['codex'],
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      {} as LoroDocumentManager
    );
    const registerAgent = vi.spyOn(lody, 'registerAgent').mockResolvedValue();

    expect(registerAgent).not.toHaveBeenCalled();

    await lody.attachRemoteBridge();
    await flushMicrotasks();

    expect(mocks.attachRemoteBridge).toHaveBeenCalledTimes(1);
    expect(registerAgent).toHaveBeenCalledTimes(1);
    expect(registerAgent).toHaveBeenCalledWith(['codex']);

    await lody.attachRemoteBridge();
    await flushMicrotasks();

    expect(registerAgent).toHaveBeenCalledTimes(1);
  });

  it('propagates machine runtime initialization failures', async () => {
    mocks.initializeRuntime.mockRejectedValueOnce(new Error('registration unavailable'));
    const documentManager = {
      ensureMachineFlockDocJoined: vi.fn(),
    } as unknown as LoroDocumentManager;
    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await expect(lody.start()).rejects.toThrow('registration unavailable');
    expect(documentManager.ensureMachineFlockDocJoined).not.toHaveBeenCalled();
  });

  it('defers builtin agent registration until initial meta sync completes', async () => {
    let resolveInitialMetaSync: ((value: boolean) => void) | undefined;
    const waitForInitialMetaSync = new Promise<boolean>((resolve) => {
      resolveInitialMetaSync = resolve;
    });
    const syncMachineFlockDoc = vi.fn(async () => true);
    const hasAgentConfig = vi.fn(async () => false);
    const createAgentConfig = vi.fn(async () => 'agent-config-id');
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: vi.fn(() => false),
      onMetaRoomSynced: vi.fn(() => () => {}),
      onStreamsOnline: vi.fn(() => () => {}),
      waitForInitialMetaSync: vi.fn(async () => await waitForInitialMetaSync),
      syncMachineFlockDoc,
      getBuiltinAgentOptOuts: vi.fn(async () => new Set()),
      hasAgentConfig,
      createAgentConfig,
      getAcpCapabilities: vi.fn(async () => ({
        cliType: 'builtin',
        agentType: 'codex',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        sourceVersion: builtinCodexSourceVersion,
        modes: [],
        models: [],
        configOptions: [],
        availableCommands: [],
        fetchedAt: 0,
      })),
      updateAcpCapabilities: vi.fn(async () => {}),
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await lody.registerAgent(['codex']);

    expect(mocks.initializeRuntime).toHaveBeenCalledTimes(1);
    expect(createAgentConfig).not.toHaveBeenCalled();

    resolveInitialMetaSync?.(true);
    await flushMicrotasks();

    expect(syncMachineFlockDoc).toHaveBeenCalledWith('machine-1', {
      reason: 'builtin-agent-registration',
    });
    expect(hasAgentConfig).toHaveBeenCalledWith('builtin', 'codex', 'machine-1');
    expect(createAgentConfig).toHaveBeenCalledWith('builtin', 'codex', 'machine-1', 'Codex');
  });

  it('skips deferred builtin registration when initial meta sync never completes', async () => {
    const createAgentConfig = vi.fn(async () => 'agent-config-id');
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: vi.fn(() => false),
      onMetaRoomSynced: vi.fn(() => () => {}),
      onStreamsOnline: vi.fn(() => () => {}),
      waitForInitialMetaSync: vi.fn(async () => false),
      syncMachineFlockDoc: vi.fn(async () => true),
      getBuiltinAgentOptOuts: vi.fn(async () => new Set()),
      hasAgentConfig: vi.fn(async () => false),
      createAgentConfig,
      getAcpCapabilities: vi.fn(async () => ({
        cliType: 'builtin',
        agentType: 'codex',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        sourceVersion: builtinCodexSourceVersion,
        modes: [],
        models: [],
        configOptions: [],
        availableCommands: [],
        fetchedAt: 0,
      })),
      updateAcpCapabilities: vi.fn(async () => {}),
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await lody.registerAgent(['codex']);
    await flushMicrotasks();

    expect(createAgentConfig).not.toHaveBeenCalled();
  });

  it('retries builtin registration with backoff when machine Flock sync is not confirmed', async () => {
    vi.useFakeTimers();
    const syncMachineFlockDoc = vi.fn(async () => true);
    syncMachineFlockDoc.mockResolvedValueOnce(false);
    syncMachineFlockDoc.mockResolvedValueOnce(false);
    const hasAgentConfig = vi.fn(async () => false);
    const createAgentConfig = vi.fn(async () => 'agent-config-id');
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: vi.fn(() => true),
      waitForInitialMetaSync: vi.fn(async () => true),
      syncMachineFlockDoc,
      getBuiltinAgentOptOuts: vi.fn(async () => new Set()),
      hasAgentConfig,
      createAgentConfig,
      getAcpCapabilities: vi.fn(async () => ({
        cliType: 'builtin',
        agentType: 'codex',
        cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
        sourceVersion: builtinCodexSourceVersion,
        modes: [],
        models: [],
        configOptions: [],
        availableCommands: [],
        fetchedAt: 0,
      })),
      updateAcpCapabilities: vi.fn(async () => {}),
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await lody.registerAgent(['codex']);
    await flushMicrotasks();

    expect(syncMachineFlockDoc).toHaveBeenCalledTimes(1);
    expect(syncMachineFlockDoc).toHaveBeenCalledWith('machine-1', {
      reason: 'builtin-agent-registration',
    });
    expect(hasAgentConfig).not.toHaveBeenCalled();
    expect(createAgentConfig).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();

    expect(syncMachineFlockDoc).toHaveBeenCalledTimes(2);
    expect(hasAgentConfig).not.toHaveBeenCalled();
    expect(createAgentConfig).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();

    expect(syncMachineFlockDoc).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushMicrotasks();

    expect(syncMachineFlockDoc).toHaveBeenCalledTimes(3);
    expect(hasAgentConfig).toHaveBeenCalledWith('builtin', 'codex', 'machine-1');
    expect(createAgentConfig).toHaveBeenCalledWith('builtin', 'codex', 'machine-1', 'Codex');
  });

  it('recovers registration failures with backoff while later providers remain usable', async () => {
    vi.useFakeTimers();
    const rows = new Set<string>();
    let fail = true;
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: () => true,
      syncMachineFlockDoc: async () => true,
      getBuiltinAgentOptOuts: async () => new Set(),
      hasAgentConfig: async (_type: string, agent: string) => rows.has(agent),
      createAgentConfig: async (_type: string, agent: string) => {
        if (agent === 'codex' && fail) throw new Error('temporary write failure');
        rows.add(agent);
        return agent;
      },
    } as unknown as LoroDocumentManager;
    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine',
        builtinAgentConfigCliTypes: ['codex', 'claude'],
      },
      documentManager
    );
    mocks.initializeRuntime.mockRejectedValueOnce(new Error('temporary initialization failure'));
    await lody.attachRemoteBridge();
    await vi.advanceTimersByTimeAsync(0);
    expect(rows.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect([...rows]).toEqual(['claude']);
    fail = false;
    await vi.advanceTimersByTimeAsync(20_000);
    expect([...rows]).toEqual(['claude', 'codex']);
    await lody.cleanup();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not write static capabilities during builtin agent registration', async () => {
    const updateAcpCapabilities = vi.fn(async () => {});
    const getAcpCapabilities = vi.fn(async () => ({
      cliType: 'builtin' as const,
      agentType: 'codex',
      cacheVersion: ACP_CAPABILITY_CACHE_VERSION,
      sourceVersion: 'builtin-codex-acp:0.10.0+codex:0.10.0',
      modes: [],
      models: [],
      configOptions: [],
      availableCommands: [],
      fetchedAt: 0,
    }));
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: vi.fn(() => true),
      waitForInitialMetaSync: vi.fn(async () => true),
      syncMachineFlockDoc: vi.fn(async () => true),
      getBuiltinAgentOptOuts: vi.fn(async () => new Set()),
      hasAgentConfig: vi.fn(async () => true),
      createAgentConfig: vi.fn(async () => 'agent-config-id'),
      getAcpCapabilities,
      updateAcpCapabilities,
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await lody.registerAgent(['codex']);
    await flushMicrotasks();

    expect(mocks.fetchAcpCapabilities).not.toHaveBeenCalled();
    expect(getAcpCapabilities).not.toHaveBeenCalled();
    expect(updateAcpCapabilities).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'legacy Pi on this machine',
      cliType: 'registry',
      agentType: 'pi-acp',
      machineId: 'machine-1',
      createsPi: false,
    },
    {
      label: 'already migrated Pi',
      cliType: 'builtin',
      agentType: 'pi',
      machineId: 'machine-1',
      createsPi: false,
    },
    {
      label: 'legacy Pi on another machine',
      cliType: 'registry',
      agentType: 'pi-acp',
      machineId: 'machine-2',
      createsPi: true,
    },
    {
      label: 'another registry provider',
      cliType: 'registry',
      agentType: 'other',
      machineId: 'machine-1',
      createsPi: true,
    },
  ])(
    'preserves provider identity during registration with $label',
    async ({ cliType, agentType, machineId, createsPi }) => {
      const existing = { id: 'existing', cliType, agentType, machineId, name: 'My provider' };
      const rows = [{ ...existing }];
      const documentManager = {
        getMachineAgentStore: () => undefined,
        hasCompletedInitialMetaSync: () => true,
        syncMachineFlockDoc: async () => true,
        getBuiltinAgentOptOuts: async () => new Set(),
        hasAgentConfig: async (type: string, agent: string, machine: string) =>
          rows.some(
            (row) => row.cliType === type && row.agentType === agent && row.machineId === machine
          ),
        createAgentConfig: async (type: string, agent: string, machine: string, name: string) => {
          const id = `created-${agent}`;
          rows.push({ id, cliType: type, agentType: agent, machineId: machine, name });
          return id;
        },
      } as unknown as LoroDocumentManager;
      const { Lody } = await import('../src/lib/lody');
      const lody = new Lody(
        {
          logger: createSilentLogger(),
          workspaceId: 'workspace-1',
          token: 'token',
          userId: 'user-1',
          machineId: 'machine-1',
          machineName: 'machine-name',
        },
        documentManager
      );

      await lody.registerAgent(['pi', 'codex']);
      await lody.registerAgent(['pi', 'codex']);

      expect(rows).toEqual([
        existing,
        ...(createsPi
          ? [
              {
                id: 'created-pi',
                cliType: 'builtin',
                agentType: 'pi',
                machineId: 'machine-1',
                name: 'Pi',
              },
            ]
          : []),
        {
          id: 'created-codex',
          cliType: 'builtin',
          agentType: 'codex',
          machineId: 'machine-1',
          name: 'Codex',
        },
      ]);
    }
  );

  // A builtin provider the user removed on this machine must not come back through the next
  // startup auto-registration. It is not in the list, but that is the result of the removal,
  // not "never created".
  it('does not recreate a builtin agent the user removed on this machine', async () => {
    const hasAgentConfig = vi.fn(async () => false);
    const createAgentConfig = vi.fn(async () => 'agent-config-id');
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: vi.fn(() => true),
      waitForInitialMetaSync: vi.fn(async () => true),
      syncMachineFlockDoc: vi.fn(async () => true),
      getBuiltinAgentOptOuts: vi.fn(async () => new Set(['kimi'])),
      hasAgentConfig,
      createAgentConfig,
      getAcpCapabilities: vi.fn(async () => null),
      updateAcpCapabilities: vi.fn(async () => {}),
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await lody.registerAgent(['kimi', 'codex']);
    await flushMicrotasks();

    // The removed type is not created.
    expect(createAgentConfig).not.toHaveBeenCalledWith(
      'builtin',
      'kimi',
      'machine-1',
      expect.anything()
    );
    // Types that were never removed still register, proving the skip is per type and does not
    // bail out of the whole loop.
    expect(createAgentConfig).toHaveBeenCalledWith('builtin', 'codex', 'machine-1', 'Codex');
  });

  it('registers DeepSeek Harness on startup and skips it when opted out', async () => {
    const createAgentConfig = vi.fn(async () => 'agent-config-id');
    const optOuts = new Set<'deepseek'>();
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: vi.fn(() => true),
      waitForInitialMetaSync: vi.fn(async () => true),
      syncMachineFlockDoc: vi.fn(async () => true),
      getBuiltinAgentOptOuts: vi.fn(async () => new Set(optOuts)),
      hasAgentConfig: vi.fn(async () => false),
      createAgentConfig,
      getAcpCapabilities: vi.fn(async () => null),
      updateAcpCapabilities: vi.fn(async () => {}),
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await lody.registerAgent(['deepseek']);
    await flushMicrotasks();

    expect(createAgentConfig).toHaveBeenCalledWith(
      'builtin',
      'deepseek',
      'machine-1',
      'DeepSeek Harness'
    );

    createAgentConfig.mockClear();
    optOuts.add('deepseek');

    await lody.registerAgent(['deepseek']);
    await flushMicrotasks();

    expect(createAgentConfig).not.toHaveBeenCalled();
  });

  it('auto-claims Lody Agent (sorbet) unless opted out or a pending setup already exists', async () => {
    const createAgentConfig = vi.fn(async () => 'sorbet-config-id');
    const optOuts = new Set<'sorbet'>();
    let pendingSetup = false;
    const documentManager = {
      getMachineAgentStore: () => undefined,
      hasCompletedInitialMetaSync: vi.fn(() => true),
      waitForInitialMetaSync: vi.fn(async () => true),
      syncMachineFlockDoc: vi.fn(async () => true),
      getBuiltinAgentOptOuts: vi.fn(async () => new Set(optOuts)),
      hasAgentConfig: vi.fn(async () => false),
      hasPendingProviderSetup: vi.fn(async () => pendingSetup),
      createAgentConfig,
      getAcpCapabilities: vi.fn(async () => null),
      updateAcpCapabilities: vi.fn(async () => {}),
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        workspaceId: 'workspace-1',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    await lody.registerAgent(['sorbet']);
    await flushMicrotasks();

    expect(createAgentConfig).toHaveBeenCalledWith('builtin', 'sorbet', 'machine-1', 'Lody Agent');

    createAgentConfig.mockClear();
    pendingSetup = true;
    await lody.registerAgent(['sorbet']);
    await flushMicrotasks();
    expect(createAgentConfig).not.toHaveBeenCalled();

    pendingSetup = false;
    optOuts.add('sorbet');
    await lody.registerAgent(['sorbet']);
    await flushMicrotasks();
    expect(createAgentConfig).not.toHaveBeenCalled();
  });

  it('defers claimable Sorbet store registration until attachRemoteBridge and preserves existing local agents during unmigrated MachineAgentStore migration', async () => {
    const sorbetDir = mkdtempSync(join(tmpdir(), 'lody-sorbet-claim-e2ee-'));
    writeFileSync(
      join(sorbetDir, 'credentials.json'),
      JSON.stringify({ openai: { type: 'api_key', key: 'sk-synthetic-claim' } })
    );
    vi.stubEnv('SORBET_DATA_DIR', sorbetDir);

    let storeMigrated = false;
    const migrateMachineAgents = vi.fn(async (_cliTypes: string[]) => {
      storeMigrated = true;
      return [];
    });
    const createdTypes: string[] = [];
    const createAgentConfig = vi.fn(async (_cliType: string, agentType: string) => {
      createdTypes.push(agentType);
      return `${agentType}-config-id`;
    });
    const documentManager = {
      ensureMachineFlockDocJoined: vi.fn(),
      getMachineAgentStore: () => ({ migrated: storeMigrated, damaged: false }),
      removeImportedAgentRecords: vi.fn(async () => {}),
      migrateMachineAgents,
      hasCompletedInitialMetaSync: vi.fn(() => true),
      waitForInitialMetaSync: vi.fn(async () => true),
      syncMachineFlockDoc: vi.fn(async () => true),
      getBuiltinAgentOptOuts: vi.fn(async () => new Set()),
      hasAgentConfig: vi.fn(async (_cliType: string, agentType: string) =>
        createdTypes.includes(agentType)
      ),
      hasPendingProviderSetup: vi.fn(async () => false),
      createAgentConfig,
      getAcpCapabilities: vi.fn(async () => null),
      updateAcpCapabilities: vi.fn(async () => {}),
      writeSorbetStoreMirror: vi.fn(async () => true),
    } as unknown as LoroDocumentManager;

    const { Lody } = await import('../src/lib/lody');
    const lody = new Lody(
      {
        logger: createSilentLogger(),
        builtinAgentConfigCliTypes: ['claude', 'codex'],
        workspaceId: 'workspace-e2ee',
        token: 'token',
        userId: 'user-1',
        machineId: 'machine-1',
        machineName: 'machine-name',
      },
      documentManager
    );

    try {
      await lody.start();
      // Give SorbetStoreMirror time to read credentials.json and invoke onClaimableStore.
      await new Promise((resolve) => setTimeout(resolve, 60));
      await flushMicrotasks();

      // Must NOT run registration or migrateMachineAgents(['sorbet']) before attachRemoteBridge!
      expect(migrateMachineAgents).not.toHaveBeenCalled();
      expect(createAgentConfig).not.toHaveBeenCalled();

      await lody.attachRemoteBridge();
      await new Promise((resolve) => setTimeout(resolve, 40));
      await flushMicrotasks();

      expect(migrateMachineAgents).toHaveBeenCalledTimes(1);
      expect(migrateMachineAgents.mock.calls[0]?.[0]).toEqual(
        expect.arrayContaining(['claude', 'codex', 'sorbet'])
      );
      expect(createdTypes).toEqual(expect.arrayContaining(['claude', 'codex', 'sorbet']));
    } finally {
      await lody.cleanup();
      vi.unstubAllEnvs();
      rmSync(sorbetDir, { recursive: true, force: true });
    }
  });
});

describe('Lody workspace cloud-port composition', () => {
  let dataDirectory: string;
  beforeEach(() => {
    dataDirectory = mkdtempSync(join(tmpdir(), 'lody-composition-data-'));
    vi.stubEnv('LODY_DATA_DIR', dataDirectory);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDirectory, { recursive: true, force: true });
  });

  it('takes over its Agents at startup when there is no cloud to synchronize with', async () => {
    const shared = new Flock() as unknown as MachineFlockWritableFlock;
    const id = 'saved-earlier' as AgentConfigId;
    writeAgentConfigToFlock(shared, {
      id,
      machineId: 'm' as MachineId,
      name: 'Saved earlier',
      description: undefined,
      cliType: 'custom',
      agentType: 'custom-earlier',
      customAcp: { command: 'earlier-agent' },
      env: { API_KEY: 'synthetic-key' },
    });
    const manager = Object.assign(Object.create(LoroDocumentManager.prototype), {
      workspaceId: 'workspace',
      logger: createSilentLogger(),
      repo: {
        openFlockDoc: async () => ({ flock: shared }),
        getMeta: () => ({ scan: async () => [] }),
        flush: async () => {},
      },
      markMachineFlockDocDirty: () => {},
    }) as LoroDocumentManager;
    const docs = vi.spyOn(LoroDocumentManager, 'create').mockResolvedValue(manager);
    try {
      const { Lody } = await import('../src/lib/lody');
      await Lody.create({
        logger: createSilentLogger(),
        workspaceId: 'workspace',
        userId: 'user-1',
        machineId: 'm',
        machineName: 'Machine',
        token: 'test',
        memoryPressure: {} as never,
        machineLifecycleCapability: {
          launchMode: 'foreground',
          canRemoteRestart: false,
          canRemoteUpgrade: false,
          reason: 'not_daemon',
        },
        cloudPort: createTestCloudPort(),
      });
      expect(manager.getMachineAgentStore()?.control({ action: 'list' })).toMatchObject({
        ok: true,
        configs: [{ id, customAcp: { command: 'earlier-agent' } }],
      });
      expect(JSON.stringify([...shared.scan()])).not.toContain('synthetic-key');
    } finally {
      docs.mockRestore();
    }
  });

  it('finishes removing imported Agent records after an interrupted start', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lody-imported-records-'));
    const shared = new Flock() as unknown as MachineFlockWritableFlock;
    const record = (id: string, machineId: string) =>
      [
        getAgentConfigRoomId(id as AgentConfigId),
        { id, machineId, name: id, cliType: 'builtin', agentType: 'codex', env: { KEY: 'x' } },
      ] as const;
    const records = new Map<string, unknown>([record('own', 'machine-1'), record('other', 'm-2')]);
    const manager = Object.assign(Object.create(LoroDocumentManager.prototype), {
      workspaceId: 'workspace-1',
      logger: createSilentLogger(),
      repo: {
        openFlockDoc: async () => ({ flock: shared }),
        getMeta: () => ({
          scan: async () => [...records.keys()].map((id) => ({ key: ['e', id], value: true })),
        }),
        getDocMeta: async (id: string) => (records.has(id) ? { meta: records.get(id) } : undefined),
        deleteDoc: async (id: string) => void records.delete(id),
        flush: async () => {},
      },
      hasCompletedInitialMetaSync: () => true,
      onMetaRoomSynced: () => () => {},
      onStreamsOnline: () => () => {},
      syncMachineFlockDoc: async () => true,
      markMachineFlockDocDirty: () => {},
    }) as LoroDocumentManager;
    const store = new MachineAgentStore({
      file: join(directory, 'agents.json'),
      machineId: 'machine-1' as MachineId,
      now: () => 1,
    });
    store.completeMigration(shared, { localAgentTypes: [], legacyConfigs: [] });
    manager.attachMachineAgentStore(store);
    try {
      const { Lody } = await import('../src/lib/lody');
      const lody = new Lody(
        {
          logger: createSilentLogger(),
          workspaceId: 'workspace-1',
          token: 'token',
          userId: 'user-1',
          machineId: 'machine-1',
          machineName: 'machine-name',
        },
        manager
      );
      await lody.registerAgent([]);
      await vi.waitFor(() =>
        expect([...records.keys()]).toEqual([getAgentConfigRoomId('other' as AgentConfigId)])
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps ordinary catalog reads available when the encrypted plugin host cannot start', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'lody-plugin-start-failure-'));
    const manager = {
      pluginWorkflows: LoroDocumentManager.prototype.pluginWorkflows,
      workflowProviders: LoroDocumentManager.prototype.workflowProviders,
      ensureMachineFlockDocJoined: () => {},
      attachMachineAgentStore: () => {},
      getMachineAgentStore: () => undefined,
    } as unknown as LoroDocumentManager;
    const docs = vi.spyOn(LoroDocumentManager, 'create').mockResolvedValue(manager);
    const repositoryDirectory = join(directory, 'blocked');
    writeFileSync(repositoryDirectory, 'not a directory');
    const native = vi.spyOn(encryptedWorkspace, 'openCliE2eeWorkspaceLegacy').mockResolvedValue({
      repositoryDirectory,
      pluginAuthoritySignal: new AbortController().signal,
      startRpc: async () => {},
      stopRpc: async () => {},
      close: async () => {},
    } as never);
    try {
      const { Lody } = await import('../src/lib/lody');
      const owner = await Lody.create({
        logger: createSilentLogger(),
        workspaceId: 'workspace',
        contentMode: 'e2ee',
        genesisHash: 'aa'.repeat(32),
        userId: 'owner',
        machineId: 'm',
        machineName: 'Machine',
        token: 'test',
        memoryPressure: {} as never,
        machineLifecycleCapability: {
          launchMode: 'foreground',
          canRemoteRestart: false,
          canRemoteUpgrade: false,
          reason: 'not_daemon',
        },
        cloudPort: createTestCloudPort({ kind: 'cloud', e2ee: {} as never }),
      });
      try {
        await owner.start();
        expect(await manager.workflowProviders('m')).toEqual([]);
        await expect(
          owner.dispatchEncryptedPluginControl({ action: 'logs', pluginId: 'example' })
        ).rejects.toThrow('unavailable');
      } finally {
        await owner.cleanup();
      }
    } finally {
      native.mockRestore();
      docs.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('opens internal extension custody before RPC and isolates enablement by encrypted identity', async () => {
    registerTestExtension();
    const directory = mkdtempSync(join(tmpdir(), 'lody-plugin-custody-'));
    const controller = new AbortController();
    const docs = vi.spyOn(LoroDocumentManager, 'create').mockResolvedValue({
      sessions: new Map(),
      ensureMachineFlockDocJoined: () => {},
      attachMachineAgentStore: () => {},
      getMachineAgentStore: () => undefined,
    } as unknown as LoroDocumentManager);
    let repositoryDirectory = join(directory, 'identity-a', 'genesis-a', 'device-a');
    const native = vi.spyOn(encryptedWorkspace, 'openCliE2eeWorkspaceLegacy').mockImplementation(
      async () =>
        ({
          repositoryDirectory,
          pluginAuthoritySignal: controller.signal,
          startRpc: async () => {},
          stopRpc: async () => {},
          close: async () => {},
        }) as never
    );
    try {
      const { Lody } = await import('../src/lib/lody');
      for (const [index, id] of ['identity-a', 'identity-b', 'identity-a'].entries()) {
        repositoryDirectory = join(
          directory,
          id,
          index === 1 ? 'genesis-b' : 'genesis-a',
          'device-a'
        );
        const owner = await Lody.create({
          logger: createSilentLogger(),
          workspaceId: 'workspace',
          contentMode: 'e2ee',
          genesisHash: (index === 1 ? 'bb' : 'aa').repeat(32),
          userId: id,
          machineId: 'm',
          machineName: 'Machine',
          token: 'test',
          cloudPort: createTestCloudPort({ kind: 'cloud', e2ee: {} as never }),
          memoryPressure: {} as never,
          localPlugin: () => {
            throw Error('plaintext plugin owner consulted');
          },
          machineLifecycleCapability: {
            launchMode: 'foreground',
            canRemoteRestart: false,
            canRemoteUpgrade: false,
            reason: 'not_daemon',
          },
        });
        try {
          const rpc = (mocks.runtimeOptions.at(-1) as MachineRuntimeOptions).handlerConfig
            .pluginRpc!;
          const catalog = () =>
            rpc(
              { workspaceId: 'workspace', machineId: 'm', method: 'plugin/catalog', params: {} },
              { machineOwner: true, userId: id }
            );
          await expect(catalog()).rejects.toThrow('unavailable');
          await owner.start();
          if (index === 0)
            await rpc(
              {
                workspaceId: 'workspace',
                machineId: 'm',
                method: 'plugin/control',
                params: {
                  pluginId: 'test-extension',
                  action: 'enable',
                  changes: { featureEnabled: false },
                },
              },
              { machineOwner: true, userId: id }
            );
          const catalogInstallations = (
            (await catalog()) as {
              installations: { manifest: { id: string }; enabled: boolean }[];
            }
          ).installations;
          expect(
            catalogInstallations.find((entry) => entry.manifest.id === 'test-extension')
          ).toMatchObject({ enabled: index !== 1 });
          if (index === 2) {
            controller.abort();
            await expect(catalog()).rejects.toThrow('unavailable');
            await expect(owner.dispatchEncryptedPluginControl({ action: 'list' })).rejects.toThrow(
              'unavailable'
            );
          }
        } finally {
          await owner.cleanup();
        }
      }
    } finally {
      native.mockRestore();
      docs.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('starts a local-IPC plugin host for plaintext cloud workspaces when enabled', async () => {
    const docs = vi.spyOn(LoroDocumentManager, 'create').mockResolvedValue({
      sessions: new Map(),
      ensureMachineFlockDocJoined: () => {},
      enableRoostCloudHistory: vi.fn(),
      attachMachineAgentStore: () => {},
      getMachineAgentStore: () => undefined,
      repo: {
        openFlockDoc: async () => ({ flock: { scan: () => [], subscribe: () => () => {} } }),
      },
    } as unknown as LoroDocumentManager);
    try {
      const { Lody } = await import('../src/lib/lody');
      const owner = await Lody.create({
        logger: createSilentLogger(),
        workspaceId: 'plaintext-cloud-workspace',
        contentMode: 'plaintext',
        enableLocalPlugin: true,
        userId: 'user-1',
        machineId: 'local-machine',
        machineName: 'MyMac',
        token: 'test',
        cloudPort: createTestCloudPort({ kind: 'cloud', e2ee: {} as never }),
        memoryPressure: {} as never,
        machineLifecycleCapability: {
          launchMode: 'foreground',
          canRemoteRestart: false,
          canRemoteUpgrade: false,
          reason: 'not_daemon',
        },
      });
      const rpc = (mocks.runtimeOptions.at(-1) as MachineRuntimeOptions).handlerConfig.pluginRpc!;
      const catalog = () =>
        rpc(
          {
            workspaceId: 'plaintext-cloud-workspace',
            machineId: 'local-machine',
            method: 'plugin/catalog',
            params: {},
          },
          { machineOwner: true, userId: 'user-1' }
        );
      try {
        await expect(catalog()).rejects.toThrow('unavailable');
        await owner.start();
        const result = (await catalog()) as {
          installations: { manifest: { id: string } }[];
        };
        expect(result.installations.some((entry) => entry.manifest.id === 'instabox')).toBe(true);
      } finally {
        await owner.cleanup();
      }
      await expect(catalog()).rejects.toThrow('unavailable');
    } finally {
      docs.mockRestore();
    }
  });

  it.each([undefined, 'plaintext', 'e2ee'] as const)(
    'retains account GitHub credentials without hosted PR linkage (mode=%s)',
    async (contentMode) => {
      const directory = mkdtempSync(join(tmpdir(), 'lody-execution-composition-'));
      const hostedTokenManager = {
        getCredentialPolicy: async () => ({ personalEnabled: true }),
      };
      const cloudPort = createTestCloudPort({
        kind: 'cloud',
        e2ee: {} as never,
        githubTokens: {
          createTokenManager: () => hostedTokenManager as never,
        },
      });
      const native = vi
        .spyOn(encryptedWorkspace, 'openCliE2eeWorkspaceLegacy')
        .mockImplementation(async () => {
          if (contentMode !== 'e2ee') throw new Error('ordinary workspace opened E2EE custody');
          return { close: async () => {}, repositoryDirectory: directory } as never;
        });
      const documents = vi.spyOn(LoroDocumentManager, 'create').mockResolvedValue({
        sessions: new Map(),
        enableRoostCloudHistory: vi.fn(),
        attachMachineAgentStore: () => {},
      } as unknown as LoroDocumentManager);
      try {
        const { Lody } = await import('../src/lib/lody');
        const lody = await Lody.create({
          logger: createSilentLogger(),
          workspaceId: 'synthetic-workspace',
          contentMode,
          genesisHash: 'ab'.repeat(32),
          token: 'synthetic-token',
          userId: 'user-1',
          machineId: 'synthetic-machine',
          machineName: 'Synthetic',
          cloudPort,
          memoryPressure: {} as never,
          machineLifecycleCapability: {
            launchMode: 'foreground',
            canRemoteRestart: false,
            canRemoteUpgrade: false,
            reason: 'not_daemon',
          },
        });
        const runtime = mocks.runtimeOptions.at(-1) as MachineRuntimeOptions;
        expect(readdirSync(directory)).toEqual([]);
        const gate = runtime.handlerConfig.encryptedExecution;
        if (contentMode === 'e2ee') {
          if (!gate) throw new Error('Missing encrypted execution gate');
          expect(
            await Effect.runPromise(
              gate.claim({
                workspaceId: 'synthetic-workspace',
                sessionId: 'session',
                userTurnId: 'turn',
                requesterUserId: 'user-1',
              })
            )
          ).toEqual({ state: 'denied' });
        } else {
          expect(gate).toBeUndefined();
          expect(readdirSync(dataDirectory)).toContain('agent-configs');
          expect(readdirSync(directory)).toEqual([]);
        }

        // Invoke Lody's production factory and the real SessionManager resolution:
        // Git commit identity follows WorkspaceFlock preferences (decoupled from GitHub
        // Act as you), while encrypted GitHub credential policy stays owner-only.
        const sessions = runtime.sessionManagerFactory();
        expect(await sessions.resolveGitIdentityOptions('user-1')).toMatchObject({
          preferMachineIdentity: true,
          preference: { mode: 'auto', overrideMyMachine: false },
        });
        expect(runtime.handlerConfig.cloudPort?.githubTokens).toBe(
          lody.options.cloudPort.githubTokens
        );
        if (contentMode === 'e2ee') {
          expect(lody.options.cloudPort.prAssociation).toBeNull();
          const tokenManager = lody.options.cloudPort.githubTokens?.createTokenManager(
            'synthetic-workspace' as WorkspaceId
          );
          expect(
            await tokenManager?.getCredentialPolicy({
              requesterUserId: 'another-user',
              machineId: 'machine-1',
            })
          ).toEqual({ personalEnabled: false });
          expect(await sessions.resolveGitIdentityOptions('another-user')).toMatchObject({
            preferMachineIdentity: false,
            preference: { mode: 'auto', overrideMyMachine: false },
          });
        } else {
          expect(lody.options.cloudPort.githubTokens).toBe(cloudPort.githubTokens);
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
        native.mockRestore();
        documents.mockRestore();
      }
    }
  );
});
