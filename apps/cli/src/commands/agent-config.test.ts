import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyAgentConfigDraft,
  getMachineFlockAgentConfigs,
  getMachineFlockProviderSetups,
  importMagpieToMachine,
  readMachineFlockRowsFromFlock,
  toOwnerAgentConfigView,
  writeMachineFlockRowToFlock,
  machineFlockKeys,
} from '@lody/shared';
import { MachineAgentStore } from '@/lib/machine-agent-store';
import { assertMagpieImportMachine, resolveMagpieImport } from './magpie-import';
import { toAgentConfigOutput } from './agent-config-output';
import type {
  AgentConfigControlOperation,
  AgentConfigMeta,
  LocalSessionControlResponse,
  MachineId,
  MachineMeta,
} from '@lody/shared';
import {
  inferAgentConfigCliType,
  resolveMachineOrThrow,
  resolveAgentConfigSelector,
} from './agent-config';

const state = vi.hoisted(() => ({
  config: undefined as AgentConfigMeta | undefined,
  saved: undefined as AgentConfigMeta | undefined,
  online: true,
  refreshResponses: [] as LocalSessionControlResponse[],
}));

vi.mock('@/utils/file-lock', () => ({
  fileLocksLegacy: { withLock: async (_key: string, action: () => Promise<unknown>) => action() },
}));

vi.mock('@/lib/command-runtime', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/command-runtime')>();
  return {
    ...original,
    getAuthContextOrThrow: () => ({ machineId: 'machine-id' }),
    resolveWorkspaceOrThrow: async () => ({ id: 'workspace-id' }),
    withWorkspaceManager: async (
      _auth: unknown,
      _workspace: unknown,
      _name: string,
      action: (manager: object) => Promise<void>
    ) =>
      action({
        getMachinePresenceView: async () => ({
          online: new Set(state.online ? ['machine-id'] : []),
          synced: true,
        }),
      }),
    listAliveDocMetas: async () => [
      {
        meta: {
          id: 'machine-id',
          name: 'Machine',
          protocolCapabilities: {
            machineAgentConfig: 1,
            magpieImport: 1,
            providerSetup: 1,
            builtinPi: 1,
          },
        },
      },
    ],
    runOneShotCommand: async (_name: string, _options: unknown, action: () => Promise<void>) =>
      action(),
    dispatchLocalControl: async (
      _message: unknown,
      options?: { onResponse?: (response: LocalSessionControlResponse) => void }
    ) => {
      for (const response of state.refreshResponses) {
        options?.onResponse?.(response);
      }
      return state.refreshResponses;
    },
    localMachineRpc: async ({ params }: { params: AgentConfigControlOperation }) => {
      if (params.action === 'save')
        state.saved = applyAgentConfigDraft(params.config, state.config);
      return {
        type: 'machine/agent-config',
        action: 'operation',
        outcome: {
          ok: true,
          ...(params.action === 'list' && state.config
            ? { configs: [toOwnerAgentConfigView(state.config, 1)] }
            : {}),
        },
      };
    },
  };
});
vi.mock('@/lib/agent-config-machine-flock', () => ({
  listMergedAgentConfigs: async () => (state.config ? [{ ...state.config, env: {} }] : []),
}));

const createAgentConfig = (overrides: Partial<AgentConfigMeta> = {}): AgentConfigMeta => ({
  id: 'agent-config-id',
  machineId: 'machine-id',
  name: 'Codex Default',
  cliType: 'builtin',
  agentType: 'codex',
  env: {},
  description: undefined,
  ...overrides,
});

const createMachine = (overrides: Partial<MachineMeta> = {}): MachineMeta => ({
  id: 'machine-id',
  name: 'Machine',
  cliVersion: '0.0.0',
  os: 'linux',
  sessions: [],
  ...overrides,
});

describe('agent-config command helpers', () => {
  it('rejects ambiguous agent config names', () => {
    expect(() =>
      resolveAgentConfigSelector(
        [
          createAgentConfig({ id: 'cfg-1', name: 'Shared' }),
          createAgentConfig({ id: 'cfg-2', name: 'Shared' }),
        ],
        { selector: 'Shared' }
      )
    ).toThrow(/ambiguous/i);
  });

  it('rejects ambiguous machine names', () => {
    expect(() =>
      resolveMachineOrThrow(
        [
          createMachine({ id: 'machine-1', name: 'Shared' }),
          createMachine({ id: 'machine-2', name: 'Shared' }),
        ],
        {
          selector: 'Shared',
          authMachineId: 'machine-1',
        }
      )
    ).toThrow(/ambiguous/i);
  });

  it('classifies unambiguous builtin agent types as builtin', () => {
    expect(inferAgentConfigCliType('sorbet')).toBe('builtin');
    expect(inferAgentConfigCliType('lody-agent')).toBe('builtin');
    expect(inferAgentConfigCliType('antigravity')).toBe('builtin');
    expect(inferAgentConfigCliType('pi')).toBe('builtin');
    expect(inferAgentConfigCliType('deepseek')).toBe('builtin');
  });

  it('keeps legacy registry aliases classified as registry', () => {
    expect(inferAgentConfigCliType('antigravity-acp')).toBe('registry');
    expect(inferAgentConfigCliType('pi-acp')).toBe('registry');
    expect(inferAgentConfigCliType('kimi')).toBe('registry');
    expect(inferAgentConfigCliType('devin')).toBe('registry');
  });
});

describe('Magpie provider imports', () => {
  const machineId = 'machine-id' as MachineId;
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lody-magpie-'));
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  function harness() {
    const store = new MachineAgentStore({
      file: join(directory, 'agents.json'),
      machineId,
      now: () => 1000,
    });
    let id = 0;
    const run = (targets?: string) =>
      importMagpieToMachine({
        machineId,
        request: resolveMagpieImport({ targets }),
        control: async (operation) => store.control(operation),
        newId: () => `magpie-${++id}` as AgentConfigMeta['id'],
      });
    const read = () => {
      const rows = readMachineFlockRowsFromFlock(store.flock);
      return {
        configs: Object.values(getMachineFlockAgentConfigs(rows)),
        setups: Object.values(getMachineFlockProviderSetups(rows)),
      };
    };
    const write = (row: Parameters<typeof writeMachineFlockRowToFlock>[1]) => {
      writeMachineFlockRowToFlock(store.flock, row);
      store.flock.commit();
    };
    return { store, write, run, read };
  }

  it('persists all eight native mappings and preserves identities across retries', async () => {
    const { run, read } = harness();
    const result = await run();
    expect(result.map((p) => p.target)).toEqual([
      'claude',
      'codex',
      'pi',
      'dsh',
      'kimi',
      'grok',
      'bub',
      'sorbet',
    ]);
    expect(read().configs.map((c) => c.agentType)).toEqual(['deepseek']);
    expect(read().setups).toHaveLength(7);
    const configs = [...read().configs, ...read().setups.map((s) => s.config)];
    expect(
      configs.every(
        (c) =>
          (c.agentType === 'sorbet'
            ? c.magpieGatewayUrl === undefined
            : c.magpieGatewayUrl === 'http://127.0.0.1:3425') &&
          c.cliType === 'builtin' &&
          c.machineId === machineId
      )
    ).toBe(true);
    expect(configs.find((c) => c.agentType === 'sorbet')).toMatchObject({
      name: 'Lody Agent',
      cliType: 'builtin',
      agentType: 'sorbet',
      env: {},
    });
    expect(configs.find((c) => c.agentType === 'pi')?.env).toEqual({});
    expect(configs.find((c) => c.agentType === 'deepseek')?.env).toEqual({
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:3425/v1',
      DEEPSEEK_API_KEY: 'magpie-lody',
    });
    const before = read();
    expect((await run()).map((p) => p.agentConfigId)).toEqual(result.map((p) => p.agentConfigId));
    expect(read()).toEqual(before);
  });

  it('retries failed setup without replacing its configuration or other providers', async () => {
    const { write, run, read } = harness();
    await run('pi');
    const original = read().setups[0]!;
    const failed = {
      ...original,
      config: { ...original.config, name: 'My Pi' },
      status: 'failed' as const,
      failureCode: 'verification-failed' as const,
    };
    write({ key: machineFlockKeys.providerSetup(failed.id), value: failed });
    await run('pi,codex');
    expect(read().setups.find((s) => s.id === original.id)).toEqual({
      ...original,
      config: failed.config,
      status: 'queued',
      attempt: 2,
    });
    expect(read().setups).toHaveLength(2);
  });

  it('rejects a machine that cannot run the selection', () => {
    const request = resolveMagpieImport({ targets: 'claude,pi' });
    const withoutPi = createMachine({
      protocolCapabilities: { magpieImport: 1, providerSetup: 1 },
    });
    expect(() => assertMagpieImportMachine(withoutPi, request)).toThrow('builtin Pi');
    expect(() => assertMagpieImportMachine(createMachine(), request)).toThrow('daemon');
    const sorbetRequest = resolveMagpieImport({ targets: 'sorbet' });
    const oldSorbetDaemon = createMachine({
      protocolCapabilities: { magpieImport: 1, providerSetup: 1, sorbetProviders: 4 },
    });
    expect(() => assertMagpieImportMachine(oldSorbetDaemon, sorbetRequest)).toThrow('Lody Agent');
  });

  it('completes a partial import without overwriting a published provider', async () => {
    const { write, run, read } = harness();
    await run('pi');
    const config = {
      ...read().setups[0]!.config,
      name: 'Preserve my Pi',
      env: { CUSTOM: 'synthetic' },
    };
    write({ key: machineFlockKeys.agentConfig(config.id), value: config });
    expect((await run('pi,codex'))[0]?.status).toBe('existing');
    expect(read().configs).toEqual([config]);
    expect(read().setups).toHaveLength(2);
  });

  it('creates a fresh setup rather than reviving a cancelled one', async () => {
    const { store, run, read } = harness();
    await run('pi');
    const cancelled = read().setups[0]!;
    store.control({
      action: 'setup-cancel',
      operationId: '00000000-0000-4000-8000-000000000001',
      id: cancelled.id,
    });
    const result = await run('pi');
    expect(result[0]?.agentConfigId).not.toBe(cancelled.id);
    expect(read().setups.map((s) => s.id)).toEqual([result[0]?.agentConfigId]);
  });
});

const syntheticEnv = {
  OPENAI_API_KEY: 'synthetic-key-never-valid',
  ORDINARY_NAME: 'synthetic-arbitrary-value',
  MULTILINE: 'synthetic-first-line\nsynthetic-second-line',
  EMPTY: '',
};

describe('agent-config output boundary', () => {
  let lines: string[];
  let directory: string;

  beforeEach(async () => {
    vi.resetModules(); // Each parse gets fresh Commander option state.
    state.config = createAgentConfig({ env: { ...syntheticEnv } });
    state.saved = undefined;
    lines = [];
    directory = await mkdtemp(join(tmpdir(), 'lody-config-output-'));
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  async function run(args: string[]) {
    const { agentConfigCommand } = await import('./agent-config');
    await agentConfigCommand.parseAsync(args, { from: 'user' });
    return lines.join('\n');
  }
  function expectNoValues(output: string) {
    for (const value of Object.values(syntheticEnv).filter(Boolean)) {
      expect(output).not.toContain(value);
      expect(output).not.toContain(JSON.stringify(value).slice(1, -1));
    }
  }

  it('imports only on the invoking machine, and only while it is online', async () => {
    vi.stubEnv('LODY_MACHINE_ID', 'unrelated-remote-machine');
    try {
      const output = JSON.parse(await run(['import-magpie', '--targets', 'dsh', '--json']));
      expect(output).toMatchObject({ ok: true, machineId: 'machine-id', synced: true });
      expect(state.saved).toMatchObject({ agentType: 'deepseek', machineId: 'machine-id' });
      state.saved = undefined;
      state.online = false;
      await expect(run(['import-magpie', '--targets', 'dsh', '--json'])).rejects.toThrow('offline');
      expect(state.saved).toBeUndefined();
    } finally {
      state.online = true;
      vi.unstubAllEnvs();
    }
  });

  it.each([false, true])(
    'show hides every env value (json=%s) without changing stored values',
    async (json) => {
      const output = await run(['show', 'agent-config-id', ...(json ? ['--json'] : [])]);
      expectNoValues(output);
      for (const key of Object.keys(syntheticEnv)) expect(output).toContain(key);
      if (json) {
        expect(JSON.parse(output).agentConfig).not.toHaveProperty('env');
        expect(JSON.parse(output).agentConfig.envKeys).toEqual(Object.keys(syntheticEnv).sort());
      } else expect(output).toContain('EMPTY=[configured]');
      expect(state.config?.env).toEqual(syntheticEnv);
    }
  );

  it('uses an allowlist even when persisted configs gain fields', () => {
    const config = {
      ...createAgentConfig({ env: syntheticEnv }),
      futureCredential: 'synthetic-future-secret',
      customAcp: { command: 'synthetic-command-secret', args: [] },
    };
    const output = JSON.stringify(toAgentConfigOutput(config));
    expect(output).not.toContain('synthetic-future-secret');
    expect(output).not.toContain('synthetic-command-secret');
  });

  it('create returns a receipt while preserving inline and file values for launch', async () => {
    const envFile = join(directory, 'config.env');
    await writeFile(envFile, `OPENAI_API_KEY=${syntheticEnv.OPENAI_API_KEY}\nEMPTY=\n`);
    const output = await run([
      'create',
      '--agent-type',
      'codex',
      '--env-file',
      envFile,
      '--env',
      `ORDINARY_NAME=${syntheticEnv.ORDINARY_NAME}`,
      '--json',
    ]);
    expectNoValues(output);
    expect(JSON.parse(output)).toEqual({
      ok: true,
      workspaceId: 'workspace-id',
      agentConfigId: state.saved?.id,
      changedFields: ['name', 'agentType', 'machineId', 'env'],
    });
    expect(state.saved?.env).toEqual({
      OPENAI_API_KEY: syntheticEnv.OPENAI_API_KEY,
      ORDINARY_NAME: syntheticEnv.ORDINARY_NAME,
      EMPTY: '',
    });
  });

  it('a name-only update cannot echo existing credentials', async () => {
    const output = await run(['update', 'agent-config-id', '--name', 'Renamed', '--json']);
    expect(JSON.parse(output)).toEqual({
      ok: true,
      workspaceId: 'workspace-id',
      agentConfigId: 'agent-config-id',
      changedFields: ['name'],
    });
    expectNoValues(output);
    expect(state.saved).toMatchObject({ name: 'Renamed', env: syntheticEnv });
  });

  it('env updates and removals persist real values without echoing them', async () => {
    const output = await run([
      'update',
      'agent-config-id',
      '--env',
      'ORDINARY_NAME=synthetic-new-value',
      '--unset-env',
      'OPENAI_API_KEY',
      '--json',
    ]);
    expectNoValues(output);
    expect(output).not.toContain('synthetic-new-value');
    expect(JSON.parse(output).changedFields).toEqual(['env']);
    expect(state.saved?.env).toEqual({
      ORDINARY_NAME: 'synthetic-new-value',
      MULTILINE: syntheticEnv.MULTILINE,
      EMPTY: '',
    });
  });

  it.each(['create', 'update'])(
    'invalid inline input in %s reports position, not contents',
    async (command) => {
      const args =
        command === 'create' ? ['create', '--agent-type', 'codex'] : ['update', 'agent-config-id'];
      await expect(
        run([...args, '--env', 'VALID=value', '--env', syntheticEnv.OPENAI_API_KEY, '--json'])
      ).rejects.toEqual(new Error('Invalid assignment at entry 2. Expected KEY=VALUE.'));
      expect(lines).toEqual([]);
      expect(state.saved).toBeUndefined();
    }
  );

  it('invalid env file input reports only the physical line number', async () => {
    const envFile = join(directory, 'invalid.env');
    await writeFile(envFile, `# comment\n\n=${syntheticEnv.OPENAI_API_KEY}\n`);
    await expect(
      run(['create', '--agent-type', 'codex', '--env-file', envFile, '--json'])
    ).rejects.toEqual(new Error('Invalid env file entry at line 3. Expected KEY=VALUE.'));
    expect(lines).toEqual([]);
    expect(state.saved).toBeUndefined();
  });

  it('normalizes the user-facing lody-agent alias to builtin sorbet on create', async () => {
    const output = await run(['create', '--agent-type', 'lody-agent', '--json']);
    expect(JSON.parse(output)).toMatchObject({
      ok: true,
      workspaceId: 'workspace-id',
      changedFields: ['name', 'agentType', 'machineId', 'env'],
    });
    expect(state.saved).toMatchObject({
      name: 'Lody Agent',
      cliType: 'builtin',
      agentType: 'sorbet',
    });
  });

  it('streams runtime download and probing progress to stderr in human mode and as progress events in jsonl mode', async () => {
    state.config = createAgentConfig({ name: 'DeepSeek Harness', agentType: 'deepseek' });
    state.refreshResponses = [
      {
        type: 'machine/acp-binary-progress',
        machineId: 'machine-id' as MachineId,
        agentType: 'deepseek',
        configId: 'agent-config-id',
        status: 'downloading',
        version: '0.3.0-rc.4',
      },
      {
        type: 'machine/acp-binary-progress',
        machineId: 'machine-id' as MachineId,
        agentType: 'deepseek',
        configId: 'agent-config-id',
        status: 'downloading',
        version: '0.3.0-rc.4',
      },
      {
        type: 'machine/acp-binary-progress',
        machineId: 'machine-id' as MachineId,
        agentType: 'deepseek',
        configId: 'agent-config-id',
        status: 'installed',
        version: '0.3.0-rc.4',
      },
      {
        type: 'machine/acp-capabilities-refresh_response',
        machineId: 'machine-id' as MachineId,
        configId: 'agent-config-id',
        cliType: 'builtin',
        agentType: 'deepseek',
        success: true,
        models: [{ modelId: 'deepseek-chat', name: 'DeepSeek Chat' }],
      },
    ];
    const stderrWrites: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    const humanStdout = await run(['refresh-capabilities', 'agent-config-id']);
    expect(stderrWrites).toEqual([
      'Downloading deepseek runtime (0.3.0-rc.4)...\n',
      'Runtime ready; probing capabilities for deepseek...\n',
    ]);
    expect(humanStdout).toContain('agent: deepseek');
    expect(humanStdout).toContain('models: 1');

    lines = [];
    stderrWrites.length = 0;
    vi.resetModules();
    const jsonlStdout = await run(['refresh-capabilities', 'agent-config-id', '--jsonl']);
    expect(stderrWrites).toEqual([]);
    const events = jsonlStdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    expect(events.map((event) => event.event)).toEqual([
      'progress',
      'progress',
      'progress',
      'response',
    ]);
    expect(events[0]).toMatchObject({
      event: 'progress',
      status: 'downloading',
      version: '0.3.0-rc.4',
    });

    lines = [];
    stderrWrites.length = 0;
    vi.resetModules();
    const jsonStdout = await run(['refresh-capabilities', 'agent-config-id', '--json']);
    expect(stderrWrites).toEqual([]);
    expect(JSON.parse(jsonStdout)).toMatchObject({
      ok: true,
      agentConfigId: 'agent-config-id',
      response: { success: true },
    });
  });
});
