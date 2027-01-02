import { createSorbetCredentialsHandler } from '@/lib/sorbet-credentials';
import type { AgentConfigId, MachineId } from '@lody/shared';
import { isPidAliveSyncLegacy } from '@lody/shared/node/process';
import * as acp from '@agentclientprotocol/sdk/unstable';
import { PROTOCOL_VERSION, type Stream } from '@agentclientprotocol/sdk/unstable';
import {
  initializeAndSetAcpSessionArchived,
  initializeAndReadAcpRateLimits,
  queryLocalAcpRateLimits,
} from './acp-runner';
import { spawn } from 'node:child_process';
import * as loginShell from './login-shell-env';
import * as setting from './setting';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __test__,
  setLocalAcpSessionArchived,
  createAcpClient,
  prepareAcpProcessEnvironmentLegacy,
  shutdownLocalAcpAgent,
  spawnAcpProcess,
} from './acp-runner';
import type { Logger } from '@/utils/logger';
import { FakeProcessTable } from '@lody/shared/node/process-testing';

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

function createFakeChildProcess(options?: {
  exitOnSigterm?: boolean;
  exitOnSigkill?: boolean;
  pid?: number;
}): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  child.exitCode = null;
  child.pid = options?.pid;
  child.kill = vi.fn((signal?: NodeJS.Signals) => {
    if (signal === 'SIGTERM' && options?.exitOnSigterm !== false) {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', 0, signal));
    }
    if (signal === 'SIGKILL' && options?.exitOnSigkill !== false) {
      child.exitCode = 137;
      queueMicrotask(() => child.emit('exit', 137, signal));
    }
    return true;
  });
  return child;
}

describe('Sorbet shared-service endpoint creation', () => {
  it.each(['saved', 'reply-lost', 'unsupported'] as const)(
    'handles %s without starting a session or replaying creation',
    async (scenario) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-sorbet-create-'));
      const registry = path.join(dir, 'registry.jsonl');
      const connector = `
      const fs = require('node:fs');
      const send = (id,result) => console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {id,method,params}=JSON.parse(line);
        if(method==='initialize') return send(id,{protocolVersion:2,info:{name:'sorbet',version:'test'},capabilities:{_meta:{'sorbet.dev':{customProviders:{version:${scenario === 'unsupported' ? 2 : 1}}}}}});
        if(method!=='_sorbet/providers/custom/create') process.exit(2);
        const provider={...params,id:'gateway'};
        fs.appendFileSync(${JSON.stringify(registry)},JSON.stringify(provider)+'\\n');
        if(${scenario === 'reply-lost'}) process.exit(1);
        send(id,{provider:{...provider,catalogRefs:[],models:provider.models.map(m=>({...m,reasoning:true}))}});
      });`;
      vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
      vi.spyOn(setting, 'resolveACPProcessLaunchAsync').mockResolvedValue({
        command: process.execPath,
        args: ['-e', connector],
      });
      const provider = {
        name: 'Office',
        protocol: 'openai-completions' as const,
        baseUrl: 'http://localhost/v1',
        models: [{ id: 'example' }],
      };
      vi.stubEnv('LODY_DATA_DIR', dir);
      try {
        const machineId = 'machine' as MachineId;
        const id = 'provider' as AgentConfigId;
        const handler = createSorbetCredentialsHandler(
          {
            getAgentConfigForMachineLaunch: async () => ({
              id,
              machineId,
              name: 'Lody Agent',
              cliType: 'builtin',
              agentType: 'sorbet',
              env: {},
              description: undefined,
            }),
          },
          machineId
        );
        const result = handler.createProvider(id, provider);
        if (scenario === 'saved')
          await expect(result).resolves.toEqual({ ...provider, id: 'gateway' });
        else await expect(result).rejects.toThrow();
        const records = fs.existsSync(registry)
          ? fs
              .readFileSync(registry, 'utf8')
              .trim()
              .split('\n')
              .map((line) => JSON.parse(line))
          : [];
        expect(records).toEqual(scenario === 'unsupported' ? [] : [{ ...provider, id: 'gateway' }]);
      } finally {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

describe('spawnAcpProcess', () => {
  it('spawns ACP agents in a detached process group on POSIX', () => {
    const child = createFakeChildProcess();
    const spawnImpl = vi.fn(() => child);

    const result = spawnAcpProcess({
      cliType: 'builtin',
      agentType: 'codex',
      workdir: '/tmp',
      env: process.env,
      command: 'test-command',
      args: ['--test'],
      spawnImpl: spawnImpl as never,
    });

    expect(result).toBe(child);
    expect(spawnImpl).toHaveBeenCalledWith('test-command', ['--test'], {
      cwd: '/tmp',
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
  });
});

describe('Codex title-agent environment', () => {
  it('isolates the title agent in the workdir Codex home', () => {
    const baseEnv = { LODY_TITLE_AGENT: '1', LODY_E2E: '1' };

    const prepared = __test__.prepareCodexHomeEnv(
      { cliType: 'builtin', agentType: 'codex', workdir: '/tmp/title-agent' },
      baseEnv
    );

    expect(prepared.isTitleAgentCodexRun).toBe(true);
    expect(prepared.shouldUseWorkdirCodexHome).toBe(true);
    expect(prepared.env.CODEX_HOME).toBe(path.join('/tmp/title-agent', '.codex'));
  });

  it('merges title isolation into existing Codex session config', () => {
    const env = __test__.withTitleAgentCodexConfig({
      CODEX_CONFIG: JSON.stringify({
        model_provider: 'gateway',
        model_providers: { gateway: { base_url: 'https://gateway.example/v1' } },
        skills: { include_instructions: true },
      }),
    });

    expect(JSON.parse(env.CODEX_CONFIG ?? '')).toEqual({
      model_provider: 'gateway',
      model_providers: { gateway: { base_url: 'https://gateway.example/v1' } },
      project_doc_max_bytes: 0,
      include_environment_context: false,
      skills: {
        include_instructions: false,
        bundled: { enabled: false },
      },
    });
  });

  it('copies custom provider config into the isolated Codex home', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-title-config-test-'));
    const sourcePath = path.join(tempDir, 'source.toml');
    const destinationPath = path.join(tempDir, 'isolated', 'config.toml');
    const config = `model_provider = "gateway"

[model_providers.gateway]
base_url = "https://gateway.example/v1"
`;
    fs.writeFileSync(sourcePath, config);
    fs.mkdirSync(path.dirname(destinationPath));

    try {
      __test__.copyTitleAgentCodexConfig(sourcePath, destinationPath);

      expect(fs.readFileSync(destinationPath, 'utf8')).toBe(config);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('still isolates non-title Codex E2E runs in the workdir', () => {
    const prepared = __test__.prepareCodexHomeEnv(
      { cliType: 'builtin', agentType: 'codex', workdir: '/tmp/codex-e2e' },
      { LODY_E2E: '1' }
    );

    expect(prepared.isTitleAgentCodexRun).toBe(false);
    expect(prepared.shouldUseWorkdirCodexHome).toBe(true);
    expect(prepared.env.CODEX_HOME).toBe(path.join('/tmp/codex-e2e', '.codex'));
  });
});

const connectTestV1Agent = (
  handlers: {
    initialize: (params: acp.InitializeRequest) => Promise<acp.InitializeResponse>;
    newSession?: (params: acp.NewSessionRequest) => Promise<acp.NewSessionResponse>;
    loadSession?: (params: acp.LoadSessionRequest) => Promise<acp.LoadSessionResponse>;
    closeSession?: (params: acp.CloseSessionRequest) => Promise<acp.CloseSessionResponse>;
    deleteSession?: (params: acp.DeleteSessionRequest) => Promise<acp.DeleteSessionResponse>;
    authenticate?: (params: acp.AuthenticateRequest) => Promise<acp.AuthenticateResponse>;
    prompt?: (params: acp.PromptRequest) => Promise<acp.PromptResponse>;
    cancel?: (params: acp.CancelNotification) => Promise<void>;
    extMethod?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  },
  stream: Stream
) => {
  let app = acp
    .agent({ name: 'test-agent' })
    .onRequest(acp.methods.agent.initialize, ({ params }) => handlers.initialize(params));
  if (handlers.newSession) {
    const fn = handlers.newSession;
    app = app.onRequest(acp.methods.agent.session.new, ({ params }) => fn(params));
  }
  if (handlers.loadSession) {
    const fn = handlers.loadSession;
    app = app.onRequest(acp.methods.agent.session.load, ({ params }) => fn(params));
  }
  if (handlers.closeSession) {
    const fn = handlers.closeSession;
    app = app.onRequest(acp.methods.agent.session.close, ({ params }) => fn(params));
  }
  if (handlers.deleteSession) {
    const fn = handlers.deleteSession;
    app = app.onRequest(acp.methods.agent.session.delete, ({ params }) => fn(params));
  }
  if (handlers.authenticate) {
    const fn = handlers.authenticate;
    app = app.onRequest(acp.methods.agent.authenticate, ({ params }) => fn(params));
  }
  if (handlers.prompt) {
    const fn = handlers.prompt;
    app = app.onRequest(acp.methods.agent.session.prompt, ({ params }) => fn(params));
  }
  if (handlers.cancel) {
    const fn = handlers.cancel;
    app = app.onNotification(acp.methods.agent.session.cancel, ({ params }) => fn(params));
  }
  if (handlers.extMethod) {
    const fn = handlers.extMethod;
    app = app.onRequest('*', ({ method, params }) =>
      fn(method, (params ?? {}) as Record<string, unknown>)
    );
  }
  const conn = app.connect(stream);
  return {
    sessionUpdate: (params: acp.SessionNotification) =>
      conn.client.notify(acp.methods.client.session.update, params),
  };
};

describe('shutdownLocalAcpAgent', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const spawnAgent = (table: FakeProcessTable): ChildProcess =>
    table.api.spawn('agent', [], { detached: true });

  /** A real AgentClient session against an in-memory agent that stores its sessions. */
  const startStoredSession = async (deletion: 'none' | 'advertised' | 'failing') => {
    const outbound = new TransformStream();
    const inbound = new TransformStream();
    const stored = new Set<string>();
    const requests: string[] = [];
    let onRequest = () => {};
    const _agent = connectTestV1Agent(
      {
        initialize: async () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {
            sessionCapabilities: { close: {}, ...(deletion === 'none' ? {} : { delete: {} }) },
          },
        }),
        newSession: async () => {
          stored.add('scratch-session');
          return { sessionId: 'scratch-session' };
        },
        closeSession: async () => {
          requests.push('close');
          onRequest();
          return {};
        },
        deleteSession: async (params) => {
          requests.push('delete');
          onRequest();
          if (deletion === 'failing') throw new Error('Synthetic delete failure');
          stored.delete(params.sessionId);
          return {};
        },
        authenticate: async () => ({}),
        prompt: async () => ({ stopReason: 'end_turn' as const }),
        cancel: async () => {},
      },
      { readable: outbound.readable, writable: inbound.writable } as Stream
    );
    const { client, acpSessionId } = await createAcpClient({
      stream: { readable: inbound.readable, writable: outbound.writable } as Stream,
      workdir: os.tmpdir(),
      logger: createSilentLogger(),
      terminalManager: {} as never,
      onUpdateMessage: () => {},
      onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    return {
      client,
      acpSessionId,
      stored,
      requests,
      observeRequests: (callback: () => void) => {
        onRequest = callback;
      },
    };
  };

  it.each([
    { deletion: 'advertised', deleteSession: true, requests: ['delete'], kept: [] },
    { deletion: 'none', deleteSession: true, requests: ['close'], kept: ['scratch-session'] },
    {
      deletion: 'advertised',
      deleteSession: false,
      requests: ['close'],
      kept: ['scratch-session'],
    },
    { deletion: 'failing', deleteSession: true, requests: ['delete'], kept: ['scratch-session'] },
  ] as const)(
    'ends a $deletion-delete session with $requests (deleteSession=$deleteSession) before terminating the process group',
    async ({ deletion, deleteSession, requests, kept }) => {
      const table = new FakeProcessTable('linux');
      const child = spawnAgent(table);
      const leader = child.pid ?? -1;
      const descendant = table.addDescendant(leader);
      const session = await startStoredSession(deletion);
      const signalsAtRequest: unknown[] = [];
      session.observeRequests(() => signalsAtRequest.push(...table.delivered));

      await shutdownLocalAcpAgent({
        agentProcess: child,
        client: session.client,
        acpSessionId: session.acpSessionId,
        deleteSession,
        logger: createSilentLogger(),
        sessionLabel: 'test-local-agent',
        nodeProcess: table.api,
      });

      expect(session.requests).toEqual(requests);
      expect([...session.stored]).toEqual(kept);
      expect(signalsAtRequest).toEqual([]);
      expect(table.delivered).toEqual([{ target: -leader, signal: 'SIGTERM' }]);
      expect(table.isAlive(descendant)).toBe(false);
    }
  );

  it('escalates to SIGKILL when the agent ignores SIGTERM', async () => {
    vi.useFakeTimers();
    const table = new FakeProcessTable('linux');
    table.queueSpawn({ ignores: ['SIGTERM'] });
    const child = spawnAgent(table);
    const leader = child.pid ?? -1;

    const shutdown = shutdownLocalAcpAgent({
      agentProcess: child,
      logger: createSilentLogger(),
      sessionLabel: 'test-local-agent',
      exitTimeoutMs: 10,
      nodeProcess: table.api,
    });
    await vi.advanceTimersByTimeAsync(20);
    await shutdown;

    expect(table.delivered).toEqual([
      { target: -leader, signal: 'SIGTERM' },
      { target: -leader, signal: 'SIGKILL' },
    ]);
    expect(table.isAlive(leader)).toBe(false);
  });

  // Probe, title, and login agents are never reused, so a survivor is logged
  // as a leak instead of failing a caller whose real work already finished.
  it('reports an agent that survives termination without rejecting', async () => {
    vi.useFakeTimers();
    const table = new FakeProcessTable('linux');
    table.queueSpawn({ ignores: ['SIGTERM', 'SIGKILL'] });
    const warnings: string[] = [];
    const logger = {
      ...createSilentLogger(),
      warn: (message: unknown) => warnings.push(String(message)),
    };

    const shutdown = shutdownLocalAcpAgent({
      agentProcess: spawnAgent(table),
      logger,
      sessionLabel: 'test-local-agent',
      exitTimeoutMs: 10,
      nodeProcess: table.api,
    });
    await vi.advanceTimersByTimeAsync(30);

    await expect(shutdown).resolves.toBeUndefined();
    expect(warnings.join('\n')).toContain(
      '[test-local-agent] ACP agent process could not be terminated'
    );
  });

  it('closes stdin and shuts down runtime before signalling the process group, even if runtime shutdown rejects', async () => {
    const table = new FakeProcessTable('linux');
    const child = spawnAgent(table);
    const leader = child.pid ?? -1;
    const events: string[] = [];

    const fakeStdin = {
      destroyed: false,
      writableEnded: false,
      writable: true,
      end: () => {
        fakeStdin.writableEnded = true;
        events.push(`stdin.end(signals=${table.delivered.length})`);
      },
    };
    Object.defineProperty(child, 'stdin', { value: fakeStdin, configurable: true });

    const failingClient = {
      shutdownRuntime: async () => {
        events.push(`shutdownRuntime(signals=${table.delivered.length})`);
        throw new Error('Synthetic runtime shutdown failure');
      },
    } as never;

    await expect(
      shutdownLocalAcpAgent({
        agentProcess: child,
        client: failingClient,
        logger: createSilentLogger(),
        sessionLabel: 'test-stdin-first',
        nodeProcess: table.api,
      })
    ).resolves.toBeUndefined();

    expect(events).toEqual(['shutdownRuntime(signals=0)', 'stdin.end(signals=0)']);
    expect(fakeStdin.writableEnded).toBe(true);
    expect(table.delivered).toEqual([{ target: -leader, signal: 'SIGTERM' }]);
    expect(table.isAlive(leader)).toBe(false);
  });

  it('lets a Windows stdio adapter exit cleanly on stdin EOF without spawning taskkill', async () => {
    vi.useFakeTimers();
    const table = new FakeProcessTable('win32');
    const child = spawnAgent(table);
    const pid = child.pid ?? -1;
    child.stdin?.once('finish', () => {
      setTimeout(() => {
        table.kill(pid, 'SIGTERM');
      }, 50);
    });

    const shutdown = shutdownLocalAcpAgent({
      agentProcess: child,
      logger: createSilentLogger(),
      sessionLabel: 'title-generator:builtin/pi',
      exitTimeoutMs: 3000,
      nodeProcess: table.api,
    });
    await vi.advanceTimersByTimeAsync(100);
    await shutdown;

    expect(table.spawned.filter((call) => call.command === 'taskkill')).toEqual([]);
    expect(table.isAlive(pid)).toBe(false);
  });

  it('skips the Windows stdin EOF grace wait and force-kills the tree when force is set', async () => {
    const table = new FakeProcessTable('win32');
    const child = spawnAgent(table);
    const pid = child.pid ?? -1;
    const descendant = table.addDescendant(pid);

    await shutdownLocalAcpAgent({
      agentProcess: child,
      logger: createSilentLogger(),
      sessionLabel: 'title-generator:builtin/pi',
      exitTimeoutMs: 3000,
      force: true,
      nodeProcess: table.api,
    });

    expect(table.spawned.filter((call) => call.command === 'taskkill').map((c) => c.args)).toEqual([
      ['/PID', String(pid), '/T', '/F'],
    ]);
    expect(table.isAlive(pid)).toBe(false);
    expect(table.isAlive(descendant)).toBe(false);
  });

  it('escalates to taskkill on Windows if the stdio adapter does not exit within EOF grace', async () => {
    vi.useFakeTimers();
    const table = new FakeProcessTable('win32');
    const child = spawnAgent(table);
    const pid = child.pid ?? -1;
    const descendant = table.addDescendant(pid);

    const shutdown = shutdownLocalAcpAgent({
      agentProcess: child,
      logger: createSilentLogger(),
      sessionLabel: 'title-generator:builtin/pi',
      exitTimeoutMs: 3000,
      nodeProcess: table.api,
    });
    await vi.advanceTimersByTimeAsync(2000);
    await shutdown;

    expect(
      table.spawned.filter((call) => call.command === 'taskkill').length
    ).toBeGreaterThanOrEqual(1);
    expect(table.isAlive(pid)).toBe(false);
    expect(table.isAlive(descendant)).toBe(false);
  });
});

describe('read-only quota ACP handshake', () => {
  it.each([true, false])(
    'queries only when advertised (query=%s), without creating a session',
    async (query) => {
      const outbound = new TransformStream();
      const inbound = new TransformStream();
      const limits = {
        rateLimits: [
          {
            limitId: 'account',
            scope: { providerId: 'example' },
            windows: [
              { usedPercent: 37, windowDurationSeconds: 18000, resetsAtEpochSeconds: null },
            ],
          },
        ],
        fetchedAtEpochSeconds: 123,
      };
      let sessions = 0;
      let initialization: unknown;
      const _server = connectTestV1Agent(
        {
          initialize: async (params) => {
            initialization = params.clientCapabilities;
            return {
              protocolVersion: PROTOCOL_VERSION,
              agentCapabilities: {
                _meta: { lody: { rateLimits: { version: 1, ...(query ? { query: true } : {}) } } },
              },
            };
          },
          newSession: async () => {
            sessions++;
            throw new Error('Unexpected session');
          },
          authenticate: async () => {
            throw new Error('Unexpected login');
          },
          prompt: async () => {
            throw new Error('Unexpected prompt');
          },
          cancel: async () => {},
          extMethod: async (method) => {
            if (method !== '_lody/rate_limits/get' && method !== 'lody/rate_limits/get')
              throw new Error(method);
            return limits;
          },
        },
        { readable: outbound.readable, writable: inbound.writable } as Stream
      );
      const result = initializeAndReadAcpRateLimits({
        readable: inbound.readable,
        writable: outbound.writable,
      } as Stream);
      if (query) await expect(result).resolves.toEqual(limits);
      else await expect(result).rejects.toThrow('unsupported');
      expect(sessions).toBe(0);
      expect(initialization).toMatchObject({
        terminal: false,
        fs: { readTextFile: false, writeTextFile: false },
      });
    }
  );
});

describe('ACP launch prerequisites', () => {
  it('requires executable OMP on the final machine PATH and allows retry after installation', async () => {
    const launch = await setting.resolveACPProcessLaunchAsync({
      cliType: 'builtin',
      agentType: 'omp',
    });
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'lody omp '));
    const file = path.join(bin, process.platform === 'win32' ? 'omp.exe' : 'omp');
    const env = { PATH: bin };
    try {
      await expect(prepareAcpProcessEnvironmentLegacy(launch, env)).rejects.toThrow(
        "Required CLI 'omp' is not installed on PATH"
      );
      fs.writeFileSync(file, '', { mode: 0o600 });
      if (process.platform !== 'win32') {
        await expect(prepareAcpProcessEnvironmentLegacy(launch, env)).rejects.toThrow(
          "Required CLI 'omp' is not installed on PATH"
        );
        fs.chmodSync(file, 0o755);
      }
      await expect(prepareAcpProcessEnvironmentLegacy(launch, env)).resolves.toBe(env);
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });

  it('leaves other launch environments unchanged even if inherited fields resemble DSH', async () => {
    const env = { PATH: '', ELECTRON_RUN_AS_NODE: '1', LODY_DSH_NODE_ARGS: 'inherited' };
    expect(
      await prepareAcpProcessEnvironmentLegacy({ command: 'other-agent', args: [] }, env)
    ).toBe(env);
  });

  it('reports Node missing before starting a builtin DSH process', async () => {
    const launch = { command: 'npx', args: [], env: { LODY_DSH_NODE_ARGS: 'synthetic' } };
    await expect(prepareAcpProcessEnvironmentLegacy(launch, { PATH: '' })).rejects.toThrow(
      '[DSH_NODE_NOT_FOUND]'
    );
  });
});

describe('ACP archive synchronization (#1537)', () => {
  it.each([
    [{ version: 1, mode: 'native' }, 'native'],
    [{ version: 1, mode: 'title-marker' }, 'title-marker'],
    [undefined, 'unsupported'],
    [{ version: 2, mode: 'native' }, 'unsupported'],
    [{ version: 1, mode: 'unknown' }, 'unsupported'],
  ] as const)('distinguishes negotiated support %j', async (capability, result) => {
    const inbound = new TransformStream();
    const outbound = new TransformStream();
    const requests: unknown[] = [];
    const unexpected = async () => {
      throw new Error('Archive must never activate an agent');
    };
    const _server = connectTestV1Agent(
      {
        initialize: async (params) => {
          expect(params.clientCapabilities).toMatchObject({
            terminal: false,
            fs: { readTextFile: false, writeTextFile: false },
          });
          return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {
              _meta: { lody: { sessionArchive: capability } },
            },
          };
        },
        newSession: unexpected,
        loadSession: unexpected,
        authenticate: unexpected,
        prompt: unexpected,
        cancel: unexpected,
        extMethod: async (method, params) => {
          requests.push({ method, params });
          return {};
        },
      },
      { readable: outbound.readable, writable: inbound.writable } as Stream
    );
    const stream = { readable: inbound.readable, writable: outbound.writable } as Stream;
    const archived = result !== 'title-marker';
    {
      await expect(
        initializeAndSetAcpSessionArchived(stream, {
          nativeSessionId: 'exact-native-id',
          archived,
          shouldApply: async () => true,
        })
      ).resolves.toBe(result);
    }
    expect(requests).toEqual(
      result === 'unsupported'
        ? []
        : [
            {
              method: archived ? '_lody/session/archive' : '_lody/session/unarchive',
              params: { sessionId: 'exact-native-id' },
            },
          ]
    );
  });

  it.each([true, false])('checks current metadata before applying archive=%s', async (archived) => {
    const inbound = new TransformStream();
    const outbound = new TransformStream();
    const mutations: unknown[] = [];
    const unexpected = async () => {
      throw new Error('Unexpected activation');
    };
    const _server = connectTestV1Agent(
      {
        initialize: async () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {
            _meta: { lody: { sessionArchive: { version: 1, mode: 'native' } } },
          },
        }),
        newSession: unexpected,
        authenticate: unexpected,
        prompt: unexpected,
        cancel: unexpected,
        extMethod: async (method, params) => {
          mutations.push({ method, params });
          return {};
        },
      },
      { readable: outbound.readable, writable: inbound.writable } as Stream
    );
    await expect(
      initializeAndSetAcpSessionArchived(
        { readable: inbound.readable, writable: outbound.writable } as Stream,
        {
          nativeSessionId: 'old-native-id',
          archived,
          shouldApply: async () => false,
        }
      )
    ).resolves.toBe('superseded');
    expect(mutations).toEqual([]);
  });
});

describe('archive ACP process ownership', () => {
  it.each([false, true])(
    'releases a real custom ACP process on cancelled=%s',
    async (cancelled) => {
      vi.stubEnv('LODY_DISABLE_SHELL_ENV', '1');
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-archive-process-'));
      const script = path.join(directory, 'agent.cjs');
      const resultFile = path.join(directory, 'state.json');
      const pidFile = path.join(directory, 'pid');
      fs.writeFileSync(
        script,
        `
const fs = require('node:fs');
fs.writeFileSync(process.env.PID_FILE, String(process.pid));
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
 const {id, method, params} = JSON.parse(line);
 if (id === undefined) return;
 let result;
 if (method === 'initialize') result = {protocolVersion: 1, agentCapabilities: {_meta: {lody: {sessionArchive: {version: 1, mode: 'native'}}}}};
 else if (method === '_lody/session/archive') { fs.writeFileSync(process.env.RESULT_FILE, JSON.stringify(params)); result = {}; }
 else throw new Error('Unexpected method');
 console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
});
`
      );
      const controller = new AbortController();
      try {
        const operation = setLocalAcpSessionArchived({
          cliType: 'custom',
          agentType: 'fixture',
          customAcp: { command: process.execPath, args: [script] },
          env: { ...process.env, PID_FILE: pidFile, RESULT_FILE: resultFile },
          nativeSessionId: 'exact-native-id',
          archived: true,
          logger: createSilentLogger(),
          signal: controller.signal,
          shouldApply: async () => {
            if (cancelled) {
              controller.abort();
              return new Promise<boolean>(() => {});
            }
            return true;
          },
        });
        if (cancelled) await expect(operation).rejects.toThrow();
        else await expect(operation).resolves.toBe('native');
        const pid = Number(fs.readFileSync(pidFile, 'utf8'));
        expect(isPidAliveSyncLegacy(pid)).toBe(false);
        expect(fs.existsSync(resultFile)).toBe(!cancelled);
        if (!cancelled)
          expect(JSON.parse(fs.readFileSync(resultFile, 'utf8'))).toEqual({
            sessionId: 'exact-native-id',
          });
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
  );

  it('strips user piExtensions from standalone archive handshakes while preserving piPath', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-archive-pi-ext-'));
    const script = path.join(directory, 'agent.js');
    fs.writeFileSync(
      script,
      `
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') {
    console.log(JSON.stringify({jsonrpc:'2.0', id, result: {protocolVersion: 1, agentCapabilities: {}}}));
  }
});
`
    );
    const resolveSpy = vi.spyOn(setting, 'resolveACPProcessLaunchAsync').mockResolvedValue({
      command: process.execPath,
      args: [script],
    });
    vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
    try {
      const outcome = await setLocalAcpSessionArchived({
        cliType: 'builtin',
        agentType: 'pi',
        runtimeOverrides: {
          piPath: '/custom/pi',
          piExtensions: ['/nonexistent/stale-extension.ts'],
        },
        nativeSessionId: '/tmp/session.jsonl',
        archived: true,
        logger: createSilentLogger(),
        shouldApply: async () => true,
      });
      expect(outcome).toBe('unsupported');
      expect(resolveSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeOverrides: { piPath: '/custom/pi' },
        })
      );
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('builtin agy quota command', () => {
  const quota = {
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                window: 'weekly',
                remaining_fraction: 0.25,
                reset_time: '2030-01-08T12:00:00Z',
              },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0 },
            ],
          },
          {
            name: 'Other models',
            buckets: [{ id: 'other-weekly', window: 'weekly', remaining_fraction: 1 }],
          },
        ],
      },
    },
  };
  it('queries the selected binary and account environment without creating a model turn', async () => {
    vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
    vi.spyOn(setting, 'resolveACPProcessLaunchAsync').mockResolvedValue({
      command: '/selected/agy',
      args: ['acp'],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    });
    try {
      const snapshot = await queryLocalAcpRateLimits({
        cliType: 'builtin',
        agentType: 'antigravity',
        workdir: os.tmpdir(),
        env: { AGY_TEST_ACCOUNT: 'chosen', ELECTRON_RUN_AS_NODE: '1' },
        logger: createSilentLogger(),
        terminalManager: {} as never,
        onUpdateMessage: () => {},
        onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        spawnImpl: ((command, args, options) =>
          spawn(
            process.execPath,
            [
              '-e',
              `
          if (${JSON.stringify('/selected/agy')} !== ${JSON.stringify(command)} || process.env.AGY_TEST_ACCOUNT !== 'chosen' || process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== 'true' || process.env.ELECTRON_RUN_AS_NODE !== undefined) process.exit(2);
          if (JSON.stringify(process.argv.slice(1)) !== JSON.stringify(['--print','/usage','--output-format','json'])) process.exit(3);
          console.log(${JSON.stringify(JSON.stringify(quota))});
        `,
              '--',
              ...args,
            ],
            options
          )) as NonNullable<Parameters<typeof queryLocalAcpRateLimits>[0]['spawnImpl']>,
      });
      expect(snapshot.rateLimits[0]).toEqual({
        limitId: 'antigravity',
        scope: { providerId: 'antigravity' },
        windows: [
          {
            label: 'Gemini Models',
            usedPercent: 75,
            windowDurationSeconds: 604800,
            resetsAtEpochSeconds: Date.parse('2030-01-08T12:00:00Z') / 1000,
          },
          {
            label: 'Gemini Models',
            usedPercent: 100,
            windowDurationSeconds: 18000,
            resetsAtEpochSeconds: null,
          },
          {
            label: 'Other models',
            usedPercent: 0,
            windowDurationSeconds: 604800,
            resetsAtEpochSeconds: null,
          },
        ],
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('agy quota failure isolation', () => {
  const options = () => ({
    cliType: 'builtin' as const,
    agentType: 'antigravity',
    workdir: os.tmpdir(),
    env: {},
    logger: createSilentLogger(),
    terminalManager: {} as never,
    onUpdateMessage: () => {},
    onRequestPermission: async () => ({ outcome: { outcome: 'cancelled' as const } }),
  });
  it.each([
    'invalid json',
    JSON.stringify({
      status: 'SUCCESS',
      num_turns: 1,
      command: { name: 'usage', data: { groups: [] } },
    }),
    JSON.stringify({
      status: 'SUCCESS',
      num_turns: 0,
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini',
              buckets: [{ id: 'weekly', window: 'weekly', remaining_fraction: 2 }],
            },
          ],
        },
      },
    }),
  ])(
    'rejects unavailable or malformed quota without returning a fabricated reading: %#',
    async (payload) => {
      vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
      vi.spyOn(setting, 'resolveACPProcessLaunchAsync').mockResolvedValue({
        command: '/selected/agy',
        args: ['acp'],
      });
      try {
        await expect(
          queryLocalAcpRateLimits({
            ...options(),
            spawnImpl: ((_cmd, _args, opts) =>
              spawn(
                process.execPath,
                ['-e', `console.log(${JSON.stringify(payload)})`],
                opts
              )) as never,
          })
        ).rejects.toThrow();
      } finally {
        vi.restoreAllMocks();
      }
    }
  );
  it('cancels the owned quota child and waits for its exit before allowing a retry', async () => {
    vi.spyOn(loginShell, 'getLoginShellEnvLegacy').mockResolvedValue({});
    vi.spyOn(setting, 'resolveACPProcessLaunchAsync').mockResolvedValue({
      command: '/selected/agy',
      args: ['acp'],
    });
    const controller = new AbortController();
    let ready = () => {};
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let child: ChildProcess | undefined;
    try {
      const outcome = queryLocalAcpRateLimits({
        ...options(),
        signal: controller.signal,
        spawnImpl: ((_cmd, _args, opts) => {
          child = spawn(
            process.execPath,
            ['-e', "console.error('ready'); setInterval(()=>{}, 10000);"],
            opts
          );
          child.stderr?.on('data', (chunk) => {
            if (String(chunk).includes('ready')) ready();
          });
          return child;
        }) as never,
      });
      const rejected = expect(outcome).rejects.toThrow();
      await started;
      controller.abort();
      await rejected;
      expect(child?.exitCode !== null || child?.signalCode !== null).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('spawnAcpProcess ELECTRON_RUN_AS_NODE handling', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('preserves ELECTRON_RUN_AS_NODE when spawning process.execPath and strips it for other commands', () => {
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1');
    const captured: Array<{ command: string; env: NodeJS.ProcessEnv | undefined }> = [];
    const spawnImpl = ((
      command: string,
      _args: readonly string[],
      options?: { env?: NodeJS.ProcessEnv }
    ) => {
      captured.push({ command, env: options?.env ? { ...options.env } : undefined });
      return new EventEmitter() as unknown as ChildProcess;
    }) as NonNullable<Parameters<typeof spawnAcpProcess>[0]['spawnImpl']>;

    spawnAcpProcess({
      cliType: 'builtin',
      agentType: 'codex',
      workdir: os.tmpdir(),
      env: {},
      command: process.execPath,
      args: ['codex-acp.js'],
      spawnImpl,
    });
    spawnAcpProcess({
      cliType: 'builtin',
      agentType: 'antigravity',
      workdir: os.tmpdir(),
      env: { ELECTRON_RUN_AS_NODE: '1' },
      command: '/selected/agy',
      args: ['acp'],
      spawnImpl,
    });

    expect(captured).toHaveLength(2);
    expect(captured[0]?.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(captured[1]?.env?.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });
});
