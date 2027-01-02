import { describe, expect, it, vi } from 'vitest';
import { Flock } from '@loro-dev/flock-wasm';
import {
  applyProviderSetupCancellationToFlock,
  deleteMachineFlockRowFromFlock,
  getMachineFlockAgentConfigs,
  getMachineFlockProviderSetups,
  getMachineFlockProviderSetupCancellations,
  machineFlockKeys,
  readMachineFlockRowsFromFlock,
  writeMachineFlockRowToFlock,
  type AgentConfigId,
  type MachineFlockKey,
  type MachineFlockWritableFlock,
  type MachineId,
  type ProviderSetupStatus,
  type ProviderSetupTask,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroRepo } from 'loro-repo';

import type { Logger } from '@/utils/logger';
import { ProviderSetupManager, type ProviderSetupManagerOptions } from './provider-setup-manager';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as codexProfiles from '../agent/codex-profile-store';
import * as agentProfiles from '../agent/agent-profile-store';
import { registerProfileProcess } from '../agent/profile-process-usage';

class FakeMachineFlock implements MachineFlockWritableFlock {
  readonly rows = new Map<string, { key: MachineFlockKey; value: unknown }>();
  readonly commitSnapshots: string[][] = [];

  scan(options?: { prefix?: readonly unknown[] }) {
    return [...this.rows.values()].filter((row) =>
      options?.prefix ? options.prefix.every((part, index) => row.key[index] === part) : true
    );
  }

  set(key: MachineFlockKey, value: unknown): void {
    this.rows.set(JSON.stringify(key), { key: [...key] as MachineFlockKey, value });
  }

  delete(key: MachineFlockKey): void {
    this.rows.delete(JSON.stringify(key));
  }

  commit(): void {
    this.commitSnapshots.push([...this.rows.keys()].sort());
  }
}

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

const setupId = 'setup-1' as AgentConfigId;
const machineId = 'machine-1' as MachineId;
const workspaceId = 'workspace-1' as WorkspaceId;

function createSetup(
  status: ProviderSetupStatus = 'queued',
  configOverrides: Partial<ProviderSetupTask['config']> = {}
): ProviderSetupTask {
  return {
    v: 1,
    id: setupId,
    machineId,
    config: {
      id: setupId,
      machineId,
      name: 'Codex',
      description: undefined,
      cliType: 'builtin',
      agentType: 'codex',
      env: {},
      prompt: '',
      ...configOverrides,
    },
    status,
    attempt: 1,
    createdAt: 10,
    updatedAt: 10,
  };
}

function createHarnessForFlock<TFlock extends MachineFlockWritableFlock>(
  flock: TFlock,
  overrides: Partial<ProviderSetupManagerOptions['execution']> = {}
) {
  const flush = vi.fn(async () => undefined);
  const repo = {
    openFlockDoc: vi.fn(async () => ({ flock })),
    flush,
  } as unknown as LoroRepo;
  const execution = {
    getMachineAcpBinaryStatus: vi.fn(async () => ({
      type: 'machine/acp-binary-status_response' as const,
      machineId,
      agentType: 'codex',
      success: true,
      status: 'installed' as const,
    })),
    refreshMachineAcpCapabilities: vi.fn(async () => ({
      type: 'machine/acp-capabilities-refresh_response' as const,
      machineId,
      configId: setupId,
      cliType: 'builtin' as const,
      agentType: 'codex',
      success: true,
      modes: [],
      models: [],
    })),
    ...overrides,
  } as ProviderSetupManagerOptions['execution'];
  const markMachineFlockDocDirty = vi.fn();
  const manager = new ProviderSetupManager({
    repo,
    workspaceId,
    machineId,
    execution,
    sync: { markMachineFlockDocDirty },
    logger: createSilentLogger(),
  });
  return { flock, flush, execution, markMachineFlockDocDirty, manager };
}

function createHarness(overrides: Partial<ProviderSetupManagerOptions['execution']> = {}) {
  return createHarnessForFlock(new FakeMachineFlock(), overrides);
}

it.each([false, true])(
  'retries deferred credential cleanup with a bounded timer, stop=%s',
  async (stopBeforeRetry) => {
    vi.useFakeTimers();
    const root = await mkdtemp(path.join(tmpdir(), 'lody-profile-cleanup-test-'));
    const cleaned = Promise.withResolvers<void>();
    let credentialPresent = true;
    const store = new codexProfiles.CodexProfileStore(
      root,
      {
        get: async () => undefined,
        set: async () => {},
        delete: async () => {},
      },
      async () => {
        credentialPresent = false;
        cleaned.resolve();
      }
    );
    const getter = vi.spyOn(codexProfiles, 'getCodexProfileStore').mockReturnValue(store);
    const { manager } = createHarness();
    try {
      const profile = await store.resolve(
        workspaceId,
        {
          ...createSetup().config,
          codexAuth: {
            mode: 'chatgpt',
            profileId: '60a84cb4-50fd-4590-9f69-6055ffef0c57',
          },
        },
        true
      );
      if (!profile) throw new Error('Missing synthetic profile');
      const lease = await registerProfileProcess(profile.profileDir, { directNative: true });
      lease.recordNativePid(process.pid);
      await manager.kick();
      expect(credentialPresent).toBe(true);
      const proof = path.join(profile.home, '..', 'processes', `${lease.token}.native.json`);
      await writeFile(proof, JSON.stringify({ nativeExited: true }));
      if (stopBeforeRetry) manager.stop();
      await vi.advanceTimersByTimeAsync(30_000);
      if (!stopBeforeRetry) {
        await cleaned.promise;
        await manager.kick();
      }
      expect(credentialPresent).toBe(stopBeforeRetry);
    } finally {
      manager.stop();
      getter.mockRestore();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  }
);

function seedSetup(flock: MachineFlockWritableFlock, setup = createSetup()): void {
  writeMachineFlockRowToFlock(flock, {
    key: machineFlockKeys.providerSetup(setup.id),
    value: setup,
  });
}

function readState(flock: MachineFlockWritableFlock) {
  const rows = readMachineFlockRowsFromFlock(flock);
  return {
    setup: getMachineFlockProviderSetups(rows)[setupId],
    config: getMachineFlockAgentConfigs(rows)[setupId],
    cancellation: getMachineFlockProviderSetupCancellations(rows)[setupId],
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('ProviderSetupManager', () => {
  it('continues setup after a scan failure and retries cleanup on the next kick', async () => {
    let healthy = false;
    let credentialPresent = true;
    const store = {
      list: async () => {
        if (!healthy) throw new Error('profile root unavailable');
        return [{ machineId, configId: 'orphan', profile: { profileId: 'orphan-profile' } }];
      },
      remove: async () => {
        credentialPresent = false;
        return true;
      },
    };
    const getter = vi
      .spyOn(codexProfiles, 'getCodexProfileStore')
      .mockReturnValue(store as unknown as codexProfiles.CodexProfileStore);
    const harness = createHarness();
    try {
      seedSetup(harness.flock);
      await harness.manager.kick();
      expect(readState(harness.flock).config).toBeDefined();
      expect(credentialPresent).toBe(true);
      healthy = true;
      await harness.manager.kick();
      expect(credentialPresent).toBe(false);
    } finally {
      harness.manager.stop();
      getter.mockRestore();
    }
  });

  it.each(['bub', 'dimcode', 'minimax'])(
    'verifies %s without managed downloads',
    async (agentType) => {
      const harness = createHarness({
        getMachineAcpBinaryStatus: async () => {
          throw new Error('Non-managed builtin must not enter managed runtime preparation');
        },
        refreshMachineAcpCapabilities: vi.fn(async () => ({
          type: 'machine/acp-capabilities-refresh_response' as const,
          machineId,
          configId: setupId,
          cliType: 'builtin' as const,
          agentType,
          success: true,
          modes: [],
          models: [],
        })),
      });
      seedSetup(harness.flock, createSetup('queued', { name: 'Bub', agentType }));

      await harness.manager.kick();

      expect(readState(harness.flock).config?.agentType).toBe(agentType);
      expect(readState(harness.flock).setup).toBeUndefined();
      harness.manager.stop();
    }
  );

  it.each([
    ['bub', 'spawn bub ENOENT', 'runtime-unavailable'],
    [
      'bub',
      "Failed to load plugin 'acp-server': No module named 'bub_acp_server'; No such command 'acp'",
      'runtime-unavailable',
    ],
    ['bub', 'ACP handshake timed out', 'verification-failed'],
    ['dimcode', 'spawn dimcode ENOENT', 'runtime-unavailable'],
    [
      'dimcode',
      "'dimcode' is not recognized as an internal or external command",
      'runtime-unavailable',
    ],
    ['dimcode', "error: unrecognized subcommand 'acp'", 'runtime-unavailable'],
    ['dimcode', 'ACP handshake timed out', 'verification-failed'],
    [
      'dimcode',
      'Authentication required: Provider credentials are required',
      'verification-failed',
    ],
    [
      'minimax',
      'MiniMax Code CLI (`mcode`) was not found. Install it from https://github.com/MiniMax-AI/minimax-code or set MINIMAX_CODE_PATH.',
      'runtime-unavailable',
    ],
    ['minimax', 'spawn mcode ENOENT', 'runtime-unavailable'],
    ['minimax', 'ACP handshake timed out', 'verification-failed'],
    // Sorbet runs without a sandbox when these are missing and says so on stderr,
    // which any later startup error carries. They are never why it did not start.
    [
      'sorbet',
      'ACP handshake timed out: OS sandboxing is unavailable; sessions will run without sandboxing (bubblewrap (bwrap) not found)',
      'verification-failed',
    ],
    ['sorbet', 'spawn socat ENOENT', 'verification-failed'],
    ['codex', 'spawn bwrap ENOENT', 'runtime-unavailable'],
    ['sorbet', 'ACP handshake timed out', 'verification-failed'],
  ] as const)('keeps failed %s probes unpublished: %s', async (agentType, error, failureCode) => {
    const harness = createHarness({
      refreshMachineAcpCapabilities: vi.fn(async () => ({
        type: 'machine/acp-capabilities-refresh_response' as const,
        machineId,
        configId: setupId,
        cliType: 'builtin' as const,
        agentType,
        success: false,
        error,
      })),
    });
    seedSetup(harness.flock, createSetup('queued', { name: agentType, agentType }));

    await harness.manager.kick();

    expect(readState(harness.flock).config).toBeUndefined();
    expect(readState(harness.flock).setup).toMatchObject({
      status: 'failed',
      failureCode,
      failureDetail: expect.any(String),
    });
    expect(
      (readState(harness.flock).setup as { failureDetail?: string }).failureDetail
    ).not.toContain('https://');
    harness.manager.stop();
  });

  it('fails verification when the probe succeeds with an empty model catalog', async () => {
    const harness = createHarness({
      refreshMachineAcpCapabilities: vi.fn(async () => ({
        type: 'machine/acp-capabilities-refresh_response' as const,
        machineId,
        configId: setupId,
        cliType: 'builtin' as const,
        agentType: 'devin',
        success: true,
        modes: [],
        models: [],
        capability: {
          cliType: 'builtin' as const,
          agentType: 'devin',
          modes: [],
          models: [],
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select' as const,
              currentValue: 'model-a',
              options: [],
            },
          ],
          sessionFork: false,
          acknowledgedSteer: true,
          sessionTitle: false,
          sessionForkWorktree: false,
          fetchedAt: 1,
        },
      })),
    });
    seedSetup(harness.flock, createSetup('queued', { name: 'devin', agentType: 'devin' }));

    await harness.manager.kick();

    // A degraded catalog is not a working provider: nothing is published and
    // the setup is marked failed instead of verified.
    expect(readState(harness.flock).config).toBeUndefined();
    expect(readState(harness.flock).setup).toMatchObject({
      status: 'failed',
      failureCode: 'verification-failed',
      failureDetail: 'The agent started but returned an empty model catalog.',
    });
    harness.manager.stop();
  });

  it.each(['codex', 'sorbet'] as const)(
    'waits for %s authentication and resumes the same durable config',
    async (agentType) => {
      const refresh = vi
        .fn()
        .mockResolvedValueOnce({
          type: 'machine/acp-capabilities-refresh_response',
          machineId,
          configId: setupId,
          cliType: 'builtin',
          agentType,
          success: false,
          authRequired: true,
        })
        .mockResolvedValueOnce({
          type: 'machine/acp-capabilities-refresh_response',
          machineId,
          configId: setupId,
          cliType: 'builtin',
          agentType,
          success: true,
          modes: [],
          models: [],
        });
      const harness = createHarness({ refreshMachineAcpCapabilities: refresh });
      seedSetup(harness.flock, createSetup('queued', { agentType }));

      await harness.manager.kick();
      expect(readState(harness.flock).setup?.status).toBe('awaiting-auth');
      expect(readState(harness.flock).config).toBeUndefined();

      await harness.manager.resumeAfterAuthentication(setupId);
      await harness.manager.kick();
      expect(readState(harness.flock).config).toBeDefined();
      expect(refresh).toHaveBeenCalledTimes(2);
      harness.manager.stop();
    }
  );

  it('recovers a task left in a non-interactive state after restart', async () => {
    const harness = createHarness();
    seedSetup(harness.flock, createSetup('preparing-runtime'));

    await harness.manager.kick();

    expect(readState(harness.flock).config).toBeDefined();
    expect(readState(harness.flock).setup).toBeUndefined();
    harness.manager.stop();
  });

  it('does not retry a failed task until the UI changes its state', async () => {
    const refresh = vi.fn(async () => ({
      type: 'machine/acp-capabilities-refresh_response' as const,
      machineId,
      configId: setupId,
      cliType: 'builtin' as const,
      agentType: 'codex',
      success: false,
    }));
    const harness = createHarness({ refreshMachineAcpCapabilities: refresh });
    seedSetup(harness.flock);

    await harness.manager.kick();
    expect(readState(harness.flock).setup?.status).toBe('failed');
    await harness.manager.kick();

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(readState(harness.flock).config).toBeUndefined();
    harness.manager.stop();
  });

  it('publishes a managed agent without starting it while its runtime is not downloaded', async () => {
    const harness = createHarness({
      getMachineAcpBinaryStatus: vi.fn(async () => ({
        type: 'machine/acp-binary-status_response',
        machineId,
        agentType: 'codex',
        success: true,
        status: 'not-installed',
      })),
      refreshMachineAcpCapabilities: vi.fn(async () => {
        throw new Error('Probing would download the runtime');
      }),
    });
    seedSetup(harness.flock);

    await harness.manager.kick();

    expect(readState(harness.flock).config?.agentType).toBe('codex');
    expect(readState(harness.flock).setup).toBeUndefined();
    harness.manager.stop();
  });

  it('still asks for sign-in when an account-bound agent has no downloaded runtime', async () => {
    const harness = createHarness({
      getMachineAcpBinaryStatus: vi.fn(async () => ({
        type: 'machine/acp-binary-status_response',
        machineId,
        agentType: 'claude',
        success: true,
        status: 'not-installed',
      })),
      refreshMachineAcpCapabilities: vi.fn(async () => ({
        type: 'machine/acp-capabilities-refresh_response' as const,
        machineId,
        configId: setupId,
        cliType: 'builtin' as const,
        agentType: 'claude',
        success: false,
        authRequired: true,
      })),
    });
    seedSetup(
      harness.flock,
      createSetup('queued', {
        agentType: 'claude',
        accountProfile: { mode: 'oauth', profileId: '3f1d7f54-563e-47a2-bb79-4d4a64a22345' },
      })
    );

    await harness.manager.kick();

    expect(readState(harness.flock).setup?.status).toBe('awaiting-auth');
    expect(readState(harness.flock).config).toBeUndefined();
    harness.manager.stop();
  });

  it('reports a runtime that cannot run on this machine without publishing', async () => {
    const harness = createHarness({
      getMachineAcpBinaryStatus: vi.fn(async () => ({
        type: 'machine/acp-binary-status_response',
        machineId,
        agentType: 'codex',
        success: true,
        status: 'unsupported-platform',
      })),
    });
    seedSetup(harness.flock);

    await harness.manager.kick();

    expect(readState(harness.flock).config).toBeUndefined();
    expect(readState(harness.flock).setup).toMatchObject({
      status: 'failed',
      failureCode: 'runtime-unavailable',
    });
    harness.manager.stop();
  });

  it('does not publish when the UI cancels during verification', async () => {
    const probeStarted = createDeferred<void>();
    const probeMayFinish = createDeferred<void>();
    const harness = createHarness({
      refreshMachineAcpCapabilities: vi.fn(async () => {
        probeStarted.resolve();
        await probeMayFinish.promise;
        return {
          type: 'machine/acp-capabilities-refresh_response' as const,
          machineId,
          configId: setupId,
          cliType: 'builtin' as const,
          agentType: 'codex',
          success: true,
          modes: [],
          models: [],
        };
      }),
    });
    seedSetup(harness.flock);

    const drain = harness.manager.kick();
    await probeStarted.promise;
    deleteMachineFlockRowFromFlock(harness.flock, machineFlockKeys.providerSetup(setupId));
    probeMayFinish.resolve();
    await drain;

    expect(readState(harness.flock)).toEqual({
      setup: undefined,
      config: undefined,
      cancellation: undefined,
    });
    harness.manager.stop();
  });

  it('converges cancellation over a config published concurrently on another replica', async () => {
    const rendererFlock = new Flock('renderer');
    const machineFlock = new Flock('machine');
    seedSetup(machineFlock, createSetup('verifying'));
    rendererFlock.importJson(machineFlock.exportJson());

    const refreshStarted = createDeferred<void>();
    const refreshFinished = createDeferred<{
      type: 'machine/acp-capabilities-refresh_response';
      machineId: MachineId;
      configId: AgentConfigId;
      cliType: 'builtin';
      agentType: string;
      success: true;
      modes: never[];
      models: never[];
    }>();
    const harness = createHarnessForFlock(machineFlock, {
      refreshMachineAcpCapabilities: vi.fn(async () => {
        refreshStarted.resolve();
        return refreshFinished.promise;
      }),
    });

    const publish = harness.manager.kick();
    await refreshStarted.promise;
    expect(readState(machineFlock).setup?.status).toBe('verifying');

    applyProviderSetupCancellationToFlock(rendererFlock, {
      v: 1,
      id: setupId,
      machineId,
      cancelledAt: 20,
    });
    refreshFinished.resolve({
      type: 'machine/acp-capabilities-refresh_response',
      machineId,
      configId: setupId,
      cliType: 'builtin',
      agentType: 'codex',
      success: true,
      modes: [],
      models: [],
    });
    await publish;
    expect(readState(machineFlock).config).toBeDefined();

    machineFlock.importJson(rendererFlock.exportJson());
    rendererFlock.importJson(machineFlock.exportJson());
    expect(readState(machineFlock).config).toBeDefined();
    expect(readState(rendererFlock).config).toBeDefined();

    await harness.manager.kick();
    rendererFlock.importJson(machineFlock.exportJson());
    machineFlock.importJson(rendererFlock.exportJson());

    for (const replica of [rendererFlock, machineFlock]) {
      expect(readState(replica)).toEqual({
        setup: undefined,
        config: undefined,
        cancellation: expect.objectContaining({ id: setupId, machineId }),
      });
    }
    harness.manager.stop();
  });

  it('reconciles orphaned non-Codex agent profiles and publishes verified setups with accountProfile', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'lody-agent-setup-test-'));
    let logoutCount = 0;
    const store = new agentProfiles.AgentProfileStore(root, async () => {
      logoutCount += 1;
    });
    const storeSpy = vi.spyOn(agentProfiles, 'getAgentProfileStore').mockReturnValue(store);
    try {
      const orphanProfile = await store.resolve(
        workspaceId,
        {
          id: 'orphan-agent-config' as AgentConfigId,
          machineId,
          name: 'Orphan Claude',
          cliType: 'builtin',
          agentType: 'claude',
          env: {},
          accountProfile: {
            mode: 'oauth',
            profileId: '2c5fa318-1744-4a5b-8d5c-9a8d8e8f1234',
          },
        },
        true
      );
      if (!orphanProfile) throw new Error('Expected orphan profile');
      await store.markReady(orphanProfile);

      const managedSetup = createSetup('queued', {
        name: 'Work Claude',
        agentType: 'claude',
        accountProfile: {
          mode: 'oauth',
          profileId: '3f1d7f54-563e-47a2-bb79-4d4a64a22345',
        },
        profileSharedAssets: true,
      });
      const resolvedPending = await store.resolve(workspaceId, managedSetup.config, true);
      if (!resolvedPending) throw new Error('Expected managed setup profile');
      await store.markReady(resolvedPending);

      const harness = createHarness();
      seedSetup(harness.flock, managedSetup);
      await harness.manager.kick();
      expect(logoutCount).toBe(1);
      const published = readState(harness.flock).config;
      expect(published?.accountProfile).toEqual(managedSetup.config.accountProfile);
      expect(published?.profileSharedAssets).toBe(true);
      harness.manager.stop();
    } finally {
      storeSpy.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('transitions builtin/sorbet directly to awaiting-auth without spawning refreshMachineAcpCapabilities when 0 Sorbet models exist', async () => {
    const hasSorbetAvailableModels = vi.fn(async () => false);
    const flock = new FakeMachineFlock();
    const flush = vi.fn(async () => undefined);
    const repo = {
      openFlockDoc: vi.fn(async () => ({ flock })),
      flush,
    } as unknown as LoroRepo;
    const refreshMachineAcpCapabilities = vi.fn(async () => ({
      type: 'machine/acp-capabilities-refresh_response' as const,
      machineId,
      configId: setupId,
      cliType: 'builtin' as const,
      agentType: 'sorbet',
      success: false,
      authRequired: true,
      modes: [],
      models: [],
    }));
    const manager = new ProviderSetupManager({
      repo,
      workspaceId,
      machineId,
      execution: {
        getMachineAcpBinaryStatus: vi.fn(),
        refreshMachineAcpCapabilities,
      },
      sync: { markMachineFlockDocDirty: vi.fn() },
      logger: createSilentLogger(),
      hasSorbetAvailableModels,
    } as ProviderSetupManagerOptions);

    seedSetup(
      flock,
      createSetup('queued', {
        name: 'Lody Agent',
        agentType: 'sorbet',
      })
    );

    await manager.kick();
    expect(hasSorbetAvailableModels).toHaveBeenCalledOnce();
    expect(refreshMachineAcpCapabilities).not.toHaveBeenCalled();
    expect(readState(flock)).toEqual({
      setup: expect.objectContaining({
        id: setupId,
        status: 'awaiting-auth',
      }),
      config: undefined,
      cancellation: undefined,
    });
    manager.stop();
  });

  it('runs a single refreshMachineAcpCapabilities probe and publishes builtin/sorbet when Sorbet models already exist', async () => {
    const hasSorbetAvailableModels = vi.fn(async () => true);
    const flock = new FakeMachineFlock();
    const flush = vi.fn(async () => undefined);
    const repo = {
      openFlockDoc: vi.fn(async () => ({ flock })),
      flush,
    } as unknown as LoroRepo;
    const refreshMachineAcpCapabilities = vi.fn(async () => ({
      type: 'machine/acp-capabilities-refresh_response' as const,
      machineId,
      configId: setupId,
      cliType: 'builtin' as const,
      agentType: 'sorbet',
      success: true,
      modes: [],
      models: [{ modelId: 'anthropic/claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
    }));
    const manager = new ProviderSetupManager({
      repo,
      workspaceId,
      machineId,
      execution: {
        getMachineAcpBinaryStatus: vi.fn(),
        refreshMachineAcpCapabilities,
      },
      sync: { markMachineFlockDocDirty: vi.fn() },
      logger: createSilentLogger(),
      hasSorbetAvailableModels,
    } as ProviderSetupManagerOptions);

    seedSetup(
      flock,
      createSetup('queued', {
        name: 'Lody Agent',
        agentType: 'sorbet',
      })
    );

    await manager.kick();
    expect(hasSorbetAvailableModels).toHaveBeenCalledOnce();
    expect(refreshMachineAcpCapabilities).toHaveBeenCalledOnce();
    expect(readState(flock)).toEqual({
      setup: undefined,
      config: expect.objectContaining({
        id: setupId,
        cliType: 'builtin',
        agentType: 'sorbet',
        name: 'Lody Agent',
      }),
      cancellation: undefined,
    });
    manager.stop();
  });

  it('skips the 0-model awaiting-auth shortcut when builtin/sorbet carries magpieGatewayUrl or per-config env', async () => {
    const hasSorbetAvailableModels = vi.fn(async () => false);
    const flock = new FakeMachineFlock();
    const repo = {
      openFlockDoc: vi.fn(async () => ({ flock })),
      flush: vi.fn(async () => undefined),
    } as unknown as LoroRepo;
    const refreshMachineAcpCapabilities = vi.fn(async () => ({
      type: 'machine/acp-capabilities-refresh_response' as const,
      machineId,
      configId: setupId,
      cliType: 'builtin' as const,
      agentType: 'sorbet',
      success: true,
      modes: [],
      models: [{ modelId: 'magpie/gpt-5', name: 'GPT-5' }],
    }));
    const manager = new ProviderSetupManager({
      repo,
      workspaceId,
      machineId,
      execution: {
        getMachineAcpBinaryStatus: vi.fn(),
        refreshMachineAcpCapabilities,
      },
      sync: { markMachineFlockDocDirty: vi.fn() },
      logger: createSilentLogger(),
      hasSorbetAvailableModels,
    });

    seedSetup(
      flock,
      createSetup('queued', {
        name: 'Lody Agent-magpie',
        agentType: 'sorbet',
        magpieGatewayUrl: 'http://127.0.0.1:3425',
      })
    );

    await manager.kick();
    expect(hasSorbetAvailableModels).not.toHaveBeenCalled();
    expect(refreshMachineAcpCapabilities).toHaveBeenCalledOnce();
    expect(readState(flock).config).toEqual(
      expect.objectContaining({
        id: setupId,
        agentType: 'sorbet',
        magpieGatewayUrl: 'http://127.0.0.1:3425',
      })
    );
    manager.stop();
  });
});
