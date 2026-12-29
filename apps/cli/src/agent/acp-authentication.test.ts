import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import * as acp from '@agentclientprotocol/sdk';
import * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { ACP_AUTHORIZATION_URL_MAX_LENGTH, type AgentConfigMeta } from '@lody/shared';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NodeProcessApi } from '@lody/shared/node/process';

import type { Logger } from '@/utils/logger';
import { createStdinWritableStream, createStdoutReadableStream } from '@/utils/stream';
import { AcpAuthenticationManager, probeBuiltinAuthentication } from './acp-authentication';
import * as profileUsage from './profile-process-usage';
import * as codexProfileStoreModule from './codex-profile-store';
import { CodexProfileStore, getCodexProfileStore } from './codex-profile-store';
import * as agentProfileStoreModule from './agent-profile-store';
import { AgentProfileStore } from './agent-profile-store';
import { wrapAgentProfile, wrapCodexProfile, type ResolvedManagedProfile } from './managed-profile';
import type { resolveBuiltinAuthenticationProcessLaunch } from './setting';

const sorbetControl = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@sorbetai/control', () => ({ openSorbetControl: sorbetControl.open }));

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

// A started child always has a pid; the fake process API below routes the
// process layer's signals to these fakes, never to the real OS.
const fakeChildren = new Map<number, ChildProcess>();
let nextFakePid = 70_000;

function createFakeChild(options: { ignoreSigterm?: boolean } = {}) {
  const child = new EventEmitter() as ChildProcess;
  child.exitCode = null;
  child.pid = nextFakePid++;
  fakeChildren.set(child.pid, child);
  child.stdout = null;
  child.stderr = null;
  child.kill = vi.fn((signal?: NodeJS.Signals) => {
    if (signal === 'SIGTERM' && options.ignoreSigterm) return true;
    child.exitCode = signal === 'SIGKILL' ? 137 : 0;
    queueMicrotask(() => child.emit('exit', child.exitCode, signal));
    return true;
  });
  return child;
}

function fakeNodeProcess(spawn: (...args: never[]) => unknown): NodeProcessApi {
  return {
    platform: 'linux',
    spawn: spawn as NodeProcessApi['spawn'],
    spawnIpcChild: () => {
      throw new Error('unexpected IPC child');
    },
    spawnSync: () => {
      throw new Error('authentication never runs a synchronous spawn');
    },
    kill: (target, signal) => {
      const child = fakeChildren.get(Math.abs(target));
      if (!child || child.exitCode !== null) {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }
      if (signal !== 0) child.kill(signal);
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe('AcpAuthenticationManager', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('logs a new managed ChatGPT profile into its isolated home without forcing keyring', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'lody-codex-login-'));
    try {
      const store = new CodexProfileStore(root);
      vi.spyOn(codexProfileStoreModule, 'getCodexProfileStore').mockReturnValue(store);
      const profile = await store.resolve(
        'workspace-fixture',
        {
          id: randomUUID() as AgentConfigMeta['id'],
          machineId: 'machine-fixture',
          name: 'ChatGPT',
          cliType: 'builtin',
          agentType: 'codex',
          env: {},
          codexAuth: { mode: 'chatgpt', profileId: randomUUID() },
        } as AgentConfigMeta,
        true
      );
      if (!profile) throw new Error('Missing ChatGPT profile');
      const child = createFakeChild();
      let observedEnv: NodeJS.ProcessEnv | undefined;
      const spawnProcess = vi.fn(
        (_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
          observedEnv = options.env;
          queueMicrotask(() => {
            child.exitCode = 0;
            child.emit('exit', 0, null);
          });
          return child;
        }
      );
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
        resolveAuthenticationProcessLaunch: (async () => ({
          command: '/test/codex',
          args: ['login', '--device-auth'],
          env: {},
        })) as never,
      });

      await expect(
        manager.authenticate({
          requestId: 'managed-chatgpt',
          cliType: 'builtin',
          agentType: 'codex',
          managedProfile: wrapCodexProfile(profile),
        })
      ).resolves.toEqual({ success: true, disposition: 'authenticated' });
      expect(await store.isReady(profile)).toBe(true);
      expect(spawnProcess).toHaveBeenCalledWith(
        '/test/codex',
        ['-c', 'forced_login_method="chatgpt"', 'login', '--device-auth'],
        expect.objectContaining({ env: expect.objectContaining({ CODEX_HOME: profile.home }) })
      );
      expect(JSON.parse(observedEnv?.CODEX_CONFIG ?? '{}')).not.toHaveProperty(
        'cli_auth_credentials_store'
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('authenticates multiple isolated Grok profiles concurrently with isolated GROK_HOME', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'lody-grok-concurrent-'));
    try {
      const store = new AgentProfileStore(root, async () => {});
      vi.spyOn(agentProfileStoreModule, 'getAgentProfileStore').mockReturnValue(store);
      const configA: AgentConfigMeta = {
        id: randomUUID() as AgentConfigMeta['id'],
        machineId: 'machine-fixture',
        name: 'Grok A',
        cliType: 'builtin',
        agentType: 'grok',
        env: {},
        accountProfile: { mode: 'oauth', profileId: randomUUID() },
      };
      const configB: AgentConfigMeta = {
        id: randomUUID() as AgentConfigMeta['id'],
        machineId: 'machine-fixture',
        name: 'Grok B',
        cliType: 'builtin',
        agentType: 'grok',
        env: {},
        accountProfile: { mode: 'oauth', profileId: randomUUID() },
      };
      const profileA = await store.resolve('workspace-fixture', configA, true);
      const profileB = await store.resolve('workspace-fixture', configB, true);
      if (!profileA || !profileB) throw new Error('Missing Grok profiles');

      const children: ChildProcess[] = [];
      const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
      const spawnProcess = vi.fn(
        (_command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
          const child = createFakeChild();
          children.push(child);
          calls.push({ args, env: options.env });
          return child;
        }
      );
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
        resolveAuthenticationProcessLaunch: (async () => ({
          command: '/test/grok',
          args: ['login', '--device-auth'],
          env: { GROK_DISABLE_AUTOUPDATER: '1' },
        })) as never,
      });

      const firstPromise = manager.authenticate({
        requestId: 'auth-grok-a',
        agentConfigId: configA.id,
        cliType: 'builtin',
        agentType: 'grok',
        managedProfile: wrapAgentProfile(profileA),
      });
      const secondPromise = manager.authenticate({
        requestId: 'auth-grok-b',
        agentConfigId: configB.id,
        cliType: 'builtin',
        agentType: 'grok',
        managedProfile: wrapAgentProfile(profileB),
      });

      await vi.waitFor(() => {
        expect(children.length).toBe(2);
      });
      for (const child of children) {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      }

      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(first).toEqual({ success: true, disposition: 'authenticated' });
      expect(second).toEqual({ success: true, disposition: 'authenticated' });
      expect(await store.isReady(profileA)).toBe(true);
      expect(await store.isReady(profileB)).toBe(true);
      expect(calls).toHaveLength(2);
      const callA = calls.find((call) => call.env.GROK_HOME === profileA.home);
      const callB = calls.find((call) => call.env.GROK_HOME === profileB.home);
      expect(callA?.args).toEqual(['login', '--device-auth']);
      expect(callA?.env.GROK_DISABLE_AUTOUPDATER).toBe('1');
      expect(callB?.args).toEqual(['login', '--device-auth']);
      expect(callB?.env.GROK_DISABLE_AUTOUPDATER).toBe('1');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps authentication retry available when profile record cleanup fails', async () => {
    vi.useFakeTimers();
    const managedProfile = {
      kind: 'codex-chatgpt',
      profile: {
        profileDir: '/synthetic',
        home: '/synthetic/home',
        profile: { mode: 'chatgpt', profileId: 'synthetic' },
      },
    } as ResolvedManagedProfile;
    vi.spyOn(getCodexProfileStore(), 'markChatgptReady').mockResolvedValue(undefined);
    let cleanupFails = true;
    const release = Object.assign(
      async () => {
        if (cleanupFails) throw new Error('disk unavailable');
      },
      {
        token: 'synthetic',
        recordNativePid: () => {},
        abandonBeforeSpawn: async () => {},
      }
    );
    vi.spyOn(profileUsage, 'registerProfileProcess').mockResolvedValue(release);
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      resolveLoginShellEnv: async () => ({}),
      resolveAuthenticationProcessLaunch: async () => ({
        command: '/test/codex',
        args: [],
        env: {},
      }),
      nodeProcess: fakeNodeProcess(() => {
        const child = createFakeChild();
        queueMicrotask(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        return child;
      }),
    });
    for (const requestId of ['first', 'retry']) {
      expect(
        await manager.authenticate({
          requestId,
          cliType: 'builtin',
          agentType: 'codex',
          managedProfile,
        })
      ).toEqual({ success: true, disposition: 'authenticated' });
      expect(manager.cancel(requestId).disposition).toBe('not-running');
      expect(vi.getTimerCount()).toBe(0);
      cleanupFails = false;
    }
  });

  it('reserves the login slot before asynchronous launch preparation', async () => {
    const loginShellEnv = createDeferred<Record<string, string>>();
    const successfulChild = createFakeChild();
    const spawnProcess = vi.fn(() => {
      queueMicrotask(() => {
        successfulChild.exitCode = 0;
        successfulChild.emit('exit', 0, null);
      });
      return successfulChild;
    });
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(spawnProcess),
      resolveLoginShellEnv: vi.fn(() => loginShellEnv.promise),
    });
    const input = {
      cliType: 'builtin' as const,
      agentType: 'kimi',
      runtimeOverrides: { kimiPath: '/test/kimi' },
    };

    const firstAttempt = manager.authenticate({ requestId: 'auth-1', ...input });
    await expect(manager.authenticate({ requestId: 'auth-2', ...input })).resolves.toEqual({
      success: false,
      disposition: 'error',
      error: 'Kimi Code authentication is already running',
    });

    loginShellEnv.resolve({});
    await expect(firstAttempt).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it.each([
    {
      agentType: 'antigravity',
      runtimeOverrides: { antigravityPath: '/test/agy' },
      command: '/test/agy',
      args: ['acp', '--login', '--disable-telemetry'],
    },
    {
      agentType: 'claude',
      runtimeOverrides: { claudeCodeExecutable: '/test/claude' },
      command: '/test/claude',
      args: ['auth', 'login', '--claudeai'],
    },
    {
      agentType: 'codex',
      runtimeOverrides: { codexPath: '/test/codex' },
      command: '/test/codex',
      args: ['login', '--device-auth'],
    },
    {
      agentType: 'grok',
      runtimeOverrides: { grokPath: '/test/grok' },
      command: '/test/grok',
      args: ['login', '--device-auth'],
    },
  ])(
    'runs the official $agentType login flow',
    async ({ agentType, runtimeOverrides, command, args }) => {
      const successfulChild = createFakeChild();
      const spawnProcess = vi.fn(() => {
        queueMicrotask(() => {
          successfulChild.exitCode = 0;
          successfulChild.emit('exit', 0, null);
        });
        return successfulChild;
      });
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
      });

      await expect(
        manager.authenticate({
          requestId: `auth-${agentType}`,
          cliType: 'builtin',
          agentType,
          runtimeOverrides,
        })
      ).resolves.toEqual({ success: true, disposition: 'authenticated' });
      expect(spawnProcess).toHaveBeenCalledWith(
        command,
        args,
        expect.objectContaining({ cwd: expect.any(String) })
      );
    }
  );

  it.each([
    { agentType: 'claude', input: 'browser-code', exitCode: 0 },
    { agentType: 'antigravity', input: 'browser-code', exitCode: 0 },
    {
      agentType: 'antigravity',
      input: 'https://example.test/callback?code=synthetic',
      exitCode: 0,
    },
    { agentType: 'antigravity', input: 'invalid-code', exitCode: 1 },
  ] as const)(
    'handles $agentType browser sign-in with exit $exitCode and input $input',
    async ({ agentType, input, exitCode }) => {
      const child = createFakeChild();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stdoutListening = createDeferred<void>();
      stdout.once('newListener', (event) => {
        if (event === 'data') stdoutListening.resolve();
      });
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      const receivedInput: string[] = [];
      stdin.on('data', (chunk) => receivedInput.push(String(chunk)));
      stdin.on('finish', () => {
        queueMicrotask(() => {
          child.exitCode = exitCode;
          child.emit('exit', exitCode, null);
        });
      });
      const authorizationReceived = createDeferred<void>();
      const progress = vi.fn((event: { status: string }) => {
        if (event.status === 'authorization') authorizationReceived.resolve();
      });
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(vi.fn(() => child)),
        resolveLoginShellEnv: async () => ({}),
      });
      const authentication = manager.authenticate({
        requestId: 'auth-browser',
        cliType: 'builtin',
        agentType,
        runtimeOverrides: { claudeCodeExecutable: '/test/claude', antigravityPath: '/test/agy' },
        onProgress: progress,
      });

      const authorizationUrl =
        agentType === 'claude'
          ? 'https://claude.com/cai/oauth/authorize?code=true&client_id=test&state=test'
          : 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=test';
      await stdoutListening.promise;
      stdout.write(
        'If the browser did not open, visit: ' +
          `${authorizationUrl}\n` +
          'Paste code here if prompted > '
      );
      await authorizationReceived.promise;
      expect(progress).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'authorization',
          authorizationUrl,
          acceptsAuthorizationCode: true,
        })
      );

      expect(manager.submitAuthorizationCode('auth-browser', input)).toEqual({
        success: true,
        disposition: 'input-accepted',
      });
      await expect(authentication).resolves.toMatchObject(
        exitCode === 0
          ? { success: true, disposition: 'authenticated' }
          : { success: false, disposition: 'error' }
      );
      expect(receivedInput).toEqual([`${input}\n`]);
      if (agentType === 'antigravity') {
        expect(progress.mock.calls.map(([event]) => event.status)).not.toContain('output');
      }
    }
  );

  it('cancels launch preparation without spawning and allows an immediate retry', async () => {
    const firstLoginShellEnv = createDeferred<Record<string, string>>();
    const preparationStarted = createDeferred<void>();
    let preparationCalls = 0;
    const resolveLoginShellEnv = vi.fn(() => {
      preparationCalls += 1;
      if (preparationCalls === 1) {
        preparationStarted.resolve();
        return firstLoginShellEnv.promise;
      }
      return Promise.resolve({});
    });
    const successfulChild = createFakeChild();
    const spawnProcess = vi.fn(() => {
      queueMicrotask(() => {
        successfulChild.exitCode = 0;
        successfulChild.emit('exit', 0, null);
      });
      return successfulChild;
    });
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(spawnProcess),
      resolveLoginShellEnv,
    });
    const input = {
      cliType: 'builtin' as const,
      agentType: 'kimi',
      runtimeOverrides: { kimiPath: '/test/kimi' },
    };

    const firstAttempt = manager.authenticate({ requestId: 'auth-1', ...input });
    await preparationStarted.promise;
    expect(resolveLoginShellEnv).toHaveBeenCalledOnce();
    expect(manager.cancel('auth-1')).toEqual({
      success: true,
      disposition: 'cancelled',
    });

    const retryAttempt = manager.authenticate({ requestId: 'auth-2', ...input });
    await expect(retryAttempt).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });

    firstLoginShellEnv.resolve({});
    await expect(firstAttempt).resolves.toEqual({
      success: true,
      disposition: 'cancelled',
    });
    expect(spawnProcess).toHaveBeenCalledOnce();
  });

  it('cancels while launch resolution is still installing the managed runtime', async () => {
    const resolutionStarted = createDeferred<void>();
    const resolveAuthenticationProcessLaunch: typeof resolveBuiltinAuthenticationProcessLaunch = (
      input
    ) => {
      resolutionStarted.resolve();
      return new Promise((_, reject) => {
        input.signal?.addEventListener(
          'abort',
          () =>
            reject(new DOMException('Managed runtime installation was cancelled', 'AbortError')),
          { once: true }
        );
      });
    };
    const spawnProcess = vi.fn();
    const progress = vi.fn();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(spawnProcess),
      resolveLoginShellEnv: async () => ({}),
      resolveAuthenticationProcessLaunch,
    });
    const authentication = manager.authenticate({
      requestId: 'auth-codex-download-cancel',
      cliType: 'builtin',
      agentType: 'codex',
      onProgress: progress,
    });
    await resolutionStarted.promise;

    expect(manager.cancel('auth-codex-download-cancel')).toEqual({
      success: true,
      disposition: 'cancelled',
    });
    await expect(authentication).resolves.toEqual({ success: true, disposition: 'cancelled' });
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(progress).toHaveBeenCalledWith({ status: 'cancelled' });
  });

  it('times out, escalates termination, and releases the login slot for retry', async () => {
    vi.useFakeTimers();
    const stuckChild = createFakeChild({ ignoreSigterm: true });
    const successfulChild = createFakeChild();
    const firstProcessStarted = createDeferred<void>();
    const spawnProcess = vi
      .fn()
      .mockImplementationOnce(() => {
        firstProcessStarted.resolve();
        return stuckChild;
      })
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          successfulChild.exitCode = 0;
          successfulChild.emit('exit', 0, null);
        });
        return successfulChild;
      });
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      authenticationTimeoutMs: 10,
      terminationGraceMs: 2,
      nodeProcess: fakeNodeProcess(spawnProcess),
      resolveLoginShellEnv: async () => ({}),
    });
    const input = {
      cliType: 'builtin' as const,
      agentType: 'kimi',
      runtimeOverrides: { kimiPath: '/test/kimi' },
    };

    const firstAttempt = manager.authenticate({ requestId: 'auth-1', ...input });
    await firstProcessStarted.promise;
    await vi.advanceTimersByTimeAsync(12);
    await expect(firstAttempt).resolves.toEqual({
      success: false,
      disposition: 'error',
      error: 'Kimi Code authentication timed out. Please try again.',
    });
    expect(stuckChild.kill).toHaveBeenNthCalledWith(1, 'SIGTERM');
    expect(stuckChild.kill).toHaveBeenNthCalledWith(2, 'SIGKILL');

    await expect(manager.authenticate({ requestId: 'auth-2', ...input })).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
  });

  it('keeps a replacement manager fenced after cleanup fails until the child exits', async () => {
    vi.useFakeTimers();
    const child = createFakeChild();
    child.kill = vi.fn(() => true);
    const spawned = createDeferred<void>();
    const spawnProcess = vi.fn(() => {
      spawned.resolve();
      return child;
    });
    const options = {
      nodeProcess: fakeNodeProcess(spawnProcess),
      resolveLoginShellEnv: async () => ({}),
      terminationGraceMs: 2,
    };
    const first = new AcpAuthenticationManager(createSilentLogger(), options);
    const reopened = new AcpAuthenticationManager(createSilentLogger(), options);
    const input = {
      cliType: 'custom' as const,
      agentType: 'unconfirmed-cleanup-fence',
      customAcp: { command: '/synthetic/agent', args: [] },
    };
    try {
      const original = first.authenticate({ ...input, requestId: 'original' });
      await spawned.promise;
      await vi.advanceTimersByTimeAsync(20);
      await expect(original).resolves.toMatchObject({
        success: false,
        disposition: 'error',
        error: expect.stringContaining('process cleanup is unconfirmed'),
      });
      expect(child.exitCode).toBeNull();
      await expect(
        reopened.authenticate({ ...input, requestId: 'overlap' })
      ).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining('authentication is already running'),
      });
      expect(spawnProcess).toHaveBeenCalledTimes(1);

      child.exitCode = 0;
      child.emit('exit', 0, null);
      const next = createFakeChild();
      spawnProcess.mockImplementation(() => next);
      const retry = reopened.authenticate({ ...input, requestId: 'after-exit' });
      await vi.advanceTimersByTimeAsync(20);
      await retry;
      expect(spawnProcess).toHaveBeenCalledTimes(2);
    } finally {
      child.exitCode = 0;
      child.emit('exit', 0, null);
    }
  });

  it.each(['custom', 'devin'] as const)(
    'bridges request-scoped ACP form elicitation for %s',
    async (provider) => {
      const child = createFakeChild();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      const elicitationReply = createDeferred<acp.CreateElicitationResponse>();
      const agent = acp
        .agent({ name: 'test-auth-agent' })
        .onRequest(acp.methods.agent.initialize, async ({ params }) => {
          expect(params.clientCapabilities?.auth?._meta).toEqual({
            lody: { credentialForm: { version: 1 } },
          });
          return {
            protocolVersion: params.protocolVersion,
            authMethods: [{ id: 'oauth', name: 'OAuth' }],
          };
        })
        .onRequest(acp.methods.agent.authenticate, async ({ client, requestId }) => {
          const reply = await client.request(acp.methods.client.elicitation.create, {
            mode: 'form',
            requestId,
            message: 'Complete provider sign-in',
            requestedSchema: {
              type: 'object',
              properties: {
                token: {
                  type: 'string',
                  title: 'Token',
                  default: 'must-not-cross-machine-rpc',
                  _meta: { secret: true },
                },
                account: {
                  type: 'string',
                  title: 'Account',
                  enum: ['work', 'personal'],
                  default: 'work',
                },
                domain: {
                  type: 'string',
                  title: 'Domain',
                  minLength: 0,
                },
              },
              required: ['token', 'account', 'domain'],
            },
          });
          elicitationReply.resolve(reply);
          return {};
        });
      agent.connect(
        acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
      );

      const formReceived = createDeferred<{ interactionId: string }>();
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(vi.fn(() => child)),
        resolveLoginShellEnv: async () => ({}),
      });
      const authentication = manager.authenticate({
        requestId: 'auth-custom',
        cliType: provider === 'custom' ? 'custom' : 'builtin',
        agentType: provider === 'custom' ? 'custom-test' : provider,
        runtimeOverrides: provider === 'devin' ? { devinPath: '/test/devin' } : undefined,
        customAcp: { command: '/test/custom-acp', args: [] },
        onProgress: (event) => {
          if (event.status === 'input-required') {
            expect(event.form.fields).toEqual([
              { id: 'token', type: 'secret', label: 'Token', required: true },
              {
                id: 'account',
                type: 'select',
                label: 'Account',
                required: true,
                options: [
                  { value: 'work', label: 'work' },
                  { value: 'personal', label: 'personal' },
                ],
                defaultValue: 'work',
              },
              { id: 'domain', type: 'text', label: 'Domain', required: false },
            ]);
            formReceived.resolve({ interactionId: event.interactionId });
          }
        },
      });

      const { interactionId } = await formReceived.promise;
      expect(
        manager.submitAuthenticationInput(
          'auth-custom',
          'stale-interaction',
          JSON.stringify({ action: 'accept', content: { token: 'discarded' } })
        )
      ).toMatchObject({ success: false, disposition: 'error' });
      expect(
        manager.submitAuthenticationInput(
          'auth-custom',
          interactionId,
          JSON.stringify({
            action: 'accept',
            content: { token: 'secret-value', account: 'work', domain: '' },
          })
        )
      ).toEqual({ success: true, disposition: 'input-accepted' });
      await expect(elicitationReply.promise).resolves.toEqual({
        action: 'accept',
        content: { token: 'secret-value', account: 'work', domain: '' },
      });
      await expect(authentication).resolves.toEqual({
        success: true,
        disposition: 'authenticated',
      });
    }
  );

  it.each(['initialize', 'authenticate'] as const)(
    'does not expose agent error text when ACP %s fails',
    async (failingMethod) => {
      const child = createFakeChild();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      const progress: unknown[] = [];
      const formReceived = createDeferred<string>();
      const agent = acp
        .agent({ name: 'test-auth-error-agent' })
        .onRequest(acp.methods.agent.initialize, async ({ params }) => {
          if (failingMethod === 'initialize') {
            throw new acp.RequestError(-32603, 'secret-from-agent');
          }
          return {
            protocolVersion: params.protocolVersion,
            authMethods: [{ id: 'login', name: 'Login' }],
          };
        })
        .onRequest(acp.methods.agent.authenticate, async ({ client, requestId }) => {
          const reply = await client.request(acp.methods.client.elicitation.create, {
            mode: 'form',
            requestId,
            message: 'Enter token',
            requestedSchema: {
              type: 'object',
              properties: { token: { type: 'string', title: 'Token', _meta: { secret: true } } },
              required: ['token'],
            },
          });
          if (reply.action !== 'accept') throw new Error('Expected accepted input');
          throw new acp.RequestError(-32603, `secret-from-agent ${reply.content?.token}`);
        });
      agent.connect(
        acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
      );
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(vi.fn(() => child)),
        resolveLoginShellEnv: async () => ({}),
      });
      const authentication = manager.authenticate({
        requestId: 'auth-error',
        cliType: 'custom',
        agentType: 'custom-test',
        customAcp: { command: '/test/custom-acp', args: [] },
        onProgress: (event) => {
          progress.push(event);
          if (event.status === 'input-required') formReceived.resolve(event.interactionId);
        },
      });
      if (failingMethod === 'authenticate') {
        const interactionId = await formReceived.promise;
        expect(
          manager.submitAuthenticationInput(
            'auth-error',
            interactionId,
            JSON.stringify({ action: 'accept', content: { token: 'submitted-secret' } })
          )
        ).toEqual({ success: true, disposition: 'input-accepted' });
      }
      const result = await authentication;
      expect(result).toEqual({
        success: false,
        disposition: 'error',
        error:
          failingMethod === 'initialize'
            ? 'custom-test ACP initialization failed. Check the agent configuration and try again.'
            : 'custom-test ACP authentication failed. Check the sign-in details and try again.',
      });
      expect(JSON.stringify({ result, progress })).not.toContain('secret-from-agent');
      expect(JSON.stringify({ result, progress })).not.toContain('submitted-secret');
    }
  );

  it('selects between advertised agent-driven authentication methods', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();
    const authenticatedWith = createDeferred<string>();
    const methods = Array.from({ length: 46 }, (_, index) => ({
      id: `provider-${index}`,
      name: `Provider ${index}`,
    }));
    const agent = acp
      .agent({ name: 'test-method-auth-agent' })
      .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: methods,
      }))
      .onRequest(acp.methods.agent.authenticate, async ({ params }) => {
        authenticatedWith.resolve(params.methodId);
        return {};
      });
    agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );
    const methodsReceived = createDeferred<{ interactionId: string }>();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });
    const authentication = manager.authenticate({
      requestId: 'auth-method-choice',
      cliType: 'custom',
      agentType: 'custom-methods',
      customAcp: { command: '/test/custom-acp', args: [] },
      onProgress: (event) => {
        if (event.status === 'auth-methods') {
          expect(event.authMethods.map((method) => method.id)).toEqual(
            methods.map((method) => method.id)
          );
          methodsReceived.resolve({ interactionId: event.interactionId });
        }
      },
    });

    const { interactionId } = await methodsReceived.promise;
    expect(
      manager.submitAuthenticationInput(
        'auth-method-choice',
        interactionId,
        JSON.stringify({ action: 'accept', methodId: 'provider-45' })
      )
    ).toEqual({ success: true, disposition: 'input-accepted' });
    await expect(authenticatedWith.promise).resolves.toBe('provider-45');
    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
  });

  it('uses a method picked before sign-in started without asking again', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();
    const authenticatedWith = createDeferred<string>();
    const agent = acp
      .agent({ name: 'test-preselected-auth-agent' })
      .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: [
          { id: 'oauth', name: 'OAuth' },
          { id: 'api-key', name: 'API key' },
        ],
      }))
      .onRequest(acp.methods.agent.authenticate, async ({ params }) => {
        authenticatedWith.resolve(params.methodId);
        return {};
      });
    agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );
    const progressStatuses: string[] = [];
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });
    const authentication = manager.authenticate({
      requestId: 'auth-preselected',
      cliType: 'custom',
      agentType: 'custom-preselected',
      customAcp: { command: '/test/custom-acp', args: [] },
      methodId: 'api-key',
      onProgress: (event) => progressStatuses.push(event.status),
    });

    await expect(authenticatedWith.promise).resolves.toBe('api-key');
    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
    expect(progressStatuses).not.toContain('auth-methods');
  });

  it('falls back to the advertised method when a cached pick is stale', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();
    const authenticatedWith = createDeferred<string>();
    const agent = acp
      .agent({ name: 'test-stale-method-auth-agent' })
      .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: [{ id: 'api-key', name: 'API key' }],
      }))
      .onRequest(acp.methods.agent.authenticate, async ({ params }) => {
        authenticatedWith.resolve(params.methodId);
        return {};
      });
    agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );
    const progressStatuses: string[] = [];
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });
    const authentication = manager.authenticate({
      requestId: 'auth-stale-pick',
      cliType: 'custom',
      agentType: 'custom-stale-pick',
      customAcp: { command: '/test/custom-acp', args: [] },
      methodId: 'oauth',
      onProgress: (event) => progressStatuses.push(event.status),
    });

    await expect(authenticatedWith.promise).resolves.toBe('api-key');
    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
    expect(progressStatuses).not.toContain('auth-methods');
  });

  it('cancels a pending custom ACP elicitation and terminates its process', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();
    const agent = acp
      .agent({ name: 'test-cancel-auth-agent' })
      .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: [{ id: 'oauth', name: 'OAuth' }],
      }))
      .onRequest(acp.methods.agent.authenticate, async ({ client, requestId }) => {
        await client.request(acp.methods.client.elicitation.create, {
          mode: 'form',
          requestId,
          message: 'Waiting for input',
          requestedSchema: {
            type: 'object',
            properties: { token: { type: 'string', title: 'Token' } },
          },
        });
        return {};
      });
    agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );
    const inputReceived = createDeferred<void>();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });
    const authentication = manager.authenticate({
      requestId: 'auth-cancel-custom',
      cliType: 'custom',
      agentType: 'custom-cancel',
      customAcp: { command: '/test/custom-acp', args: [] },
      onProgress: (event) => {
        if (event.status === 'input-required') inputReceived.resolve();
      },
    });

    await inputReceived.promise;
    expect(manager.cancel('auth-cancel-custom')).toEqual({
      success: true,
      disposition: 'cancelled',
    });
    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'cancelled',
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('bridges ACP URL consent without retaining authentication process output', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();
    const elicitationReply = createDeferred<acp.CreateElicitationResponse>();
    const agent = acp
      .agent({ name: 'test-url-auth-agent' })
      .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: [{ id: 'oauth', name: 'OAuth' }],
      }))
      .onRequest(acp.methods.agent.authenticate, async ({ client, requestId }) => {
        child.stderr?.write('authorization-code=must-not-cross-machine-rpc\n');
        const reply = await client.request(acp.methods.client.elicitation.create, {
          mode: 'url',
          requestId,
          elicitationId: 'oauth-url',
          message: 'Open the provider login page. Verification code: ABCD-1234',
          url: 'https://provider.example.test/oauth',
        });
        elicitationReply.resolve(reply);
        return {};
      });
    agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );

    const authorizationReceived = createDeferred<{ interactionId: string }>();
    const progress = vi.fn((event: { status: string; interactionId?: string }) => {
      if (event.status === 'authorization' && event.interactionId) {
        authorizationReceived.resolve({ interactionId: event.interactionId });
      }
    });
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });
    const authentication = manager.authenticate({
      requestId: 'auth-url',
      cliType: 'custom',
      agentType: 'custom-url',
      customAcp: { command: '/test/custom-acp', args: [] },
      onProgress: progress,
    });

    const { interactionId } = await authorizationReceived.promise;
    expect(
      manager.submitAuthenticationInput(
        'auth-url',
        interactionId,
        JSON.stringify({ action: 'accept' })
      )
    ).toEqual({ success: true, disposition: 'input-accepted' });
    await expect(elicitationReply.promise).resolves.toEqual({ action: 'accept' });
    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
    expect(progress).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'authorization',
        authorizationUrl: 'https://provider.example.test/oauth',
        userCode: 'ABCD-1234',
        requiresAuthorizationConsent: true,
      })
    );
    expect(progress).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'output' }));
  });

  it('isolates MINIMAX_DATA_DIR and marks isolated MiniMax profiles ready after protocol authentication', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'lody-minimax-proto-auth-'));
    try {
      const store = new AgentProfileStore(root, async () => {});
      vi.spyOn(agentProfileStoreModule, 'getAgentProfileStore').mockReturnValue(store);
      const config: AgentConfigMeta = {
        id: randomUUID() as AgentConfigMeta['id'],
        machineId: 'machine-fixture',
        name: 'MiniMax Work',
        cliType: 'builtin',
        agentType: 'minimax',
        env: {},
        accountProfile: { mode: 'oauth', profileId: randomUUID() },
      };
      const profile = await store.resolve('workspace-fixture', config, true);
      if (!profile) throw new Error('Missing MiniMax profile');

      vi.stubEnv('MINIMAX_PROFILE', 'leaked-profile');
      vi.stubEnv('MCODE_PROVIDER_API_KEY', 'leaked-api-key');
      vi.stubEnv('MINIMAX_CODE_PATH', '/host/mcode');
      vi.stubEnv('MCODE_INSTALL_DIR', '/host/mcode-install');

      const child = createFakeChild();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      const agent = acp
        .agent({ name: 'test-minimax-auth-agent' })
        .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
          protocolVersion: params.protocolVersion,
          authMethods: [
            { id: 'minimax-cn-oauth', name: 'Mainland China' },
            { id: 'minimax-global-oauth', name: 'Global' },
          ],
        }))
        .onRequest(acp.methods.agent.authenticate, async () => ({}));
      agent.connect(
        acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
      );

      let spawnedEnv: NodeJS.ProcessEnv | undefined;
      const methodsReceived = createDeferred<{ interactionId: string }>();
      const spawnProcess = vi.fn(
        (_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
          spawnedEnv = options.env;
          return child;
        }
      );
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
      });
      const authentication = manager.authenticate({
        requestId: 'auth-minimax-isolated',
        agentConfigId: config.id,
        cliType: 'builtin',
        agentType: 'minimax',
        managedProfile: wrapAgentProfile(profile),
        onProgress: (event) => {
          if (event.status === 'auth-methods') {
            methodsReceived.resolve({ interactionId: event.interactionId });
          }
        },
      });

      const { interactionId } = await methodsReceived.promise;
      expect(
        manager.submitAuthenticationInput(
          'auth-minimax-isolated',
          interactionId,
          JSON.stringify({ action: 'accept', methodId: 'minimax-global-oauth' })
        )
      ).toEqual({ success: true, disposition: 'input-accepted' });

      await expect(authentication).resolves.toEqual({
        success: true,
        disposition: 'authenticated',
      });
      expect(spawnedEnv?.MINIMAX_DATA_DIR).toBe(profile.home);
      expect(spawnedEnv?.MINIMAX_CODE_PATH).toBe('/host/mcode');
      expect(spawnedEnv?.MCODE_INSTALL_DIR).toBe('/host/mcode-install');
      expect(spawnedEnv?.MINIMAX_PROFILE).toBeUndefined();
      expect(spawnedEnv?.MCODE_PROVIDER_API_KEY).toBeUndefined();
      expect(await store.isReady(profile)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('declines non-HTTP ACP authorization URLs without forwarding them to the renderer', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();
    const elicitationReply = createDeferred<acp.CreateElicitationResponse>();
    const agent = acp
      .agent({ name: 'test-unsafe-url-auth-agent' })
      .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: [{ id: 'oauth', name: 'OAuth' }],
      }))
      .onRequest(acp.methods.agent.authenticate, async ({ client, requestId }) => {
        const reply = await client.request(acp.methods.client.elicitation.create, {
          mode: 'url',
          requestId,
          elicitationId: 'unsafe-url',
          message: 'Open this page',
          url: 'javascript:alert(1)',
        });
        elicitationReply.resolve(reply);
        return {};
      });
    agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );
    const progress = vi.fn();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });

    const authentication = manager.authenticate({
      requestId: 'auth-unsafe-url',
      cliType: 'custom',
      agentType: 'custom-unsafe-url',
      customAcp: { command: '/test/custom-acp', args: [] },
      onProgress: progress,
    });

    await expect(elicitationReply.promise).resolves.toEqual({ action: 'decline' });
    await expect(authentication).resolves.toEqual(
      expect.objectContaining({
        success: false,
        disposition: 'error',
        error: expect.stringContaining('unsafe authentication URL'),
      })
    );
    expect(progress).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'authorization' }));
  });

  it('does not forward an oversized fallback authorization URL from ACP stderr', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();
    const authorizationUrl = `https://provider.example.test/oauth?state=${'x'.repeat(
      ACP_AUTHORIZATION_URL_MAX_LENGTH
    )}`;
    expect(authorizationUrl.length).toBeGreaterThan(ACP_AUTHORIZATION_URL_MAX_LENGTH);
    const agent = acp
      .agent({ name: 'test-oversized-stderr-url-agent' })
      .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: [{ id: 'oauth', name: 'OAuth' }],
      }))
      .onRequest(acp.methods.agent.authenticate, async () => {
        child.stderr?.write(`Open ${authorizationUrl}\n`);
        return {};
      });
    agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );
    const progress = vi.fn();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });

    await expect(
      manager.authenticate({
        requestId: 'auth-oversized-stderr-url',
        cliType: 'custom',
        agentType: 'custom-oversized-stderr-url',
        customAcp: { command: '/test/custom-acp', args: [] },
        onProgress: progress,
      })
    ).resolves.toEqual({ success: true, disposition: 'authenticated' });
    expect(progress).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'authorization' }));
  });

  it.each([
    {
      method: { id: 'legacy-env', name: 'Legacy environment', type: 'env_var' as const },
      expected: 'only advertised the deprecated ACP env_var authentication method',
    },
    {
      method: { id: 'terminal', name: 'Terminal login', type: 'terminal' as const },
      expected: 'only advertised terminal authentication',
    },
  ])(
    'rejects unsupported $method.type ACP authentication methods',
    async ({ method, expected }) => {
      const child = createFakeChild();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      const initialize = vi.fn(async ({ params }: { params: acp.InitializeRequest }) => ({
        protocolVersion: params.protocolVersion,
        authMethods: [method],
      }));
      const agent = acp
        .agent({ name: 'test-unsupported-auth-agent' })
        .onRequest(acp.methods.agent.initialize, initialize);
      agent.connect(
        acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
      );
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(vi.fn(() => child)),
        resolveLoginShellEnv: async () => ({}),
      });

      const result = await manager.authenticate({
        requestId: `auth-${method.id}`,
        cliType: 'custom',
        agentType: 'custom-unsupported',
        customAcp: { command: '/test/custom-acp', args: [] },
      });

      expect(result).toEqual(
        expect.objectContaining({
          success: false,
          disposition: 'error',
          error: expect.stringContaining(expected),
        })
      );
      expect(initialize.mock.calls[0]?.[0].params.clientCapabilities.auth).toMatchObject({
        terminal: false,
      });
    }
  );

  it.each([
    {
      name: 'field type',
      expectedError: 'text, secret, and single-select',
      requestedSchema: {
        type: 'object' as const,
        properties: { attempts: { type: 'number' as const, title: 'Attempts' } },
      },
    },
    {
      name: 'empty field id',
      expectedError: 'text, secret, and single-select',
      requestedSchema: {
        type: 'object' as const,
        properties: { '': { type: 'string' as const, title: 'Token' } },
      },
    },
    {
      name: 'serialized size',
      expectedError: '256 KiB limit',
      requestedSchema: {
        type: 'object' as const,
        properties: {
          account: {
            type: 'string' as const,
            title: 'Account',
            enum: Array.from(
              { length: 20 },
              (_, index) => `${String(index).padStart(2, '0')}-${'x'.repeat(16_380)}`
            ),
          },
        },
      },
    },
  ])(
    'reports and declines an unsupported ACP form $name',
    async ({ requestedSchema, expectedError }) => {
      const child = createFakeChild();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = new PassThrough();
      const elicitationReply = createDeferred<acp.CreateElicitationResponse>();
      const agent = acp
        .agent({ name: 'test-unsupported-form-agent' })
        .onRequest(acp.methods.agent.initialize, async ({ params }) => ({
          protocolVersion: params.protocolVersion,
          authMethods: [{ id: 'oauth', name: 'OAuth' }],
        }))
        .onRequest(acp.methods.agent.authenticate, async ({ client, requestId }) => {
          const reply = await client.request(acp.methods.client.elicitation.create, {
            mode: 'form',
            requestId,
            message: 'Unsupported form',
            requestedSchema,
          });
          elicitationReply.resolve(reply);
          return {};
        });
      agent.connect(
        acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
      );
      const progress = vi.fn();
      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(vi.fn(() => child)),
        resolveLoginShellEnv: async () => ({}),
      });

      const authentication = manager.authenticate({
        requestId: 'auth-unsupported-form',
        cliType: 'custom',
        agentType: 'custom-form',
        customAcp: { command: '/test/custom-acp', args: [] },
        onProgress: progress,
      });

      await expect(elicitationReply.promise).resolves.toEqual({ action: 'decline' });
      await expect(authentication).resolves.toEqual(
        expect.objectContaining({
          success: false,
          disposition: 'error',
          error: expect.stringContaining('unsupported authentication form'),
        })
      );
      expect(progress).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'error',
          error: expect.stringContaining(expectedError),
        })
      );
    }
  );

  it('authenticates against an ACP v2 agent using auth/login and connection-scoped elicitation', async () => {
    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();

    const loggedInMethod = createDeferred<string>();
    const elicitationReply = createDeferred<v2.CreateElicitationResponse>();

    const v2Agent = v2
      .agent({ name: 'v2-auth-agent', version: '2.0.0' })
      .onRequest(v2.methods.agent.initialize, async ({ params }) => {
        expect(params.protocolVersion).toBe(2);
        expect(params.capabilities?.auth?.terminal).toBeUndefined();
        return {
          protocolVersion: 2,
          info: { name: 'v2-auth-agent', version: '2.0.0' },
          authMethods: [{ methodId: 'v2-api-key', name: 'V2 API Key', type: 'agent' }],
        };
      })
      .onRequest(v2.methods.agent.auth.login, async ({ params, client, requestId }) => {
        const reply = await client.request(v2.methods.client.elicitation.create, {
          mode: 'form',
          requestId,
          message: 'Enter V2 API Key',
          requestedSchema: {
            type: 'object',
            properties: {
              apiKey: {
                type: 'string',
                title: 'API Key',
                _meta: { secret: true },
              },
            },
            required: ['apiKey'],
          },
        });
        elicitationReply.resolve(reply);
        if (reply.action !== 'accept') {
          throw new v2.RequestError(-32000, 'Login declined');
        }
        loggedInMethod.resolve(params.methodId);
        return {};
      });

    v2Agent.connect(
      acp.ndJsonStream(createStdinWritableStream(stdout), createStdoutReadableStream(stdin))
    );

    const formReceived = createDeferred<{ interactionId: string }>();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });

    const authentication = manager.authenticate({
      requestId: 'auth-v2-login',
      cliType: 'custom',
      agentType: 'v2-custom-auth',
      customAcp: { command: '/test/v2-custom-acp', args: [] },
      onProgress: (event) => {
        if (event.status === 'input-required') {
          expect(event.form.fields).toEqual([
            { id: 'apiKey', type: 'secret', label: 'API Key', required: true },
          ]);
          formReceived.resolve({ interactionId: event.interactionId });
        }
      },
    });

    const { interactionId } = await Promise.race([
      formReceived.promise,
      authentication.then((early) => {
        throw new Error(`Authentication settled before elicitation: ${JSON.stringify(early)}`);
      }),
    ]);
    expect(
      manager.submitAuthenticationInput(
        'auth-v2-login',
        interactionId,
        JSON.stringify({
          action: 'accept',
          content: { apiKey: 'sk-v2-secret' },
        })
      )
    ).toEqual({ success: true, disposition: 'input-accepted' });

    await expect(elicitationReply.promise).resolves.toEqual({
      action: 'accept',
      content: { apiKey: 'sk-v2-secret' },
    });
    await expect(loggedInMethod.promise).resolves.toBe('v2-api-key');
    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
  });
});

describe('probeBuiltinAuthentication', () => {
  // The probe merges process.env; a developer's or agent's own Anthropic/Bedrock
  // settings would otherwise short-circuit it to env authentication.
  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (/^(?:ANTHROPIC_|CLAUDE_CODE_USE_|AWS_BEARER_TOKEN_BEDROCK$)/u.test(key)) {
        vi.stubEnv(key, undefined);
      }
    }
  });

  it.each(['pi', 'devin', 'kimi', 'grok'] as const)(
    'does not spawn a status process for %s',
    async (agentType) => {
      const spawnProcess = vi.fn();
      await expect(
        probeBuiltinAuthentication({
          cliType: 'builtin',
          agentType,
          logger: createSilentLogger(),
          nodeProcess: fakeNodeProcess(spawnProcess),
          resolveLoginShellEnv: async () => ({}),
        })
      ).resolves.toEqual({ status: 'unknown' });
      expect(spawnProcess).not.toHaveBeenCalled();
    }
  );
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('recognizes an authenticated Claude credential store', async () => {
    const child = createFakeChild();
    const spawnProcess = vi.fn(() => {
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      });
      return child;
    });

    await expect(
      probeBuiltinAuthentication({
        cliType: 'builtin',
        agentType: 'claude',
        runtimeOverrides: { claudeCodeExecutable: '/test/claude' },
        logger: createSilentLogger(),
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
      })
    ).resolves.toEqual({ status: 'authenticated' });
    expect(spawnProcess).toHaveBeenCalledWith(
      '/test/claude',
      ['auth', 'status', '--json'],
      expect.objectContaining({ stdio: 'ignore' })
    );
  });

  it('leaves Codex authentication requirements to the ACP adapter', async () => {
    const spawnProcess = vi.fn();

    await expect(
      probeBuiltinAuthentication({
        cliType: 'builtin',
        agentType: 'codex',
        runtimeOverrides: { codexPath: '/test/codex' },
        env: { CODEX_API_KEY: '', OPENAI_API_KEY: '' },
        logger: createSilentLogger(),
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
      })
    ).resolves.toEqual({ status: 'unknown' });
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it('returns the Claude subscription method when local credentials are missing', async () => {
    const child = createFakeChild();
    const spawnProcess = vi.fn(() => {
      queueMicrotask(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return child;
    });

    await expect(
      probeBuiltinAuthentication({
        cliType: 'builtin',
        agentType: 'claude',
        runtimeOverrides: { claudeCodeExecutable: '/test/claude' },
        logger: createSilentLogger(),
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
      })
    ).resolves.toMatchObject({
      status: 'unauthenticated',
      authMethods: [
        expect.objectContaining({ id: 'claude-ai-login', name: 'Claude subscription' }),
      ],
    });
  });

  it.each([
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ])('defers to Claude ACP when %s is set', async (key) => {
    const spawnProcess = vi.fn();

    await expect(
      probeBuiltinAuthentication({
        cliType: 'builtin',
        agentType: 'claude',
        runtimeOverrides: { claudeCodeExecutable: '/test/claude' },
        env: { [key]: 'configured' },
        logger: createSilentLogger(),
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({}),
      })
    ).resolves.toEqual({ status: 'unknown' });
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});

it('keeps Sorbet text prompts blank-allowed and forwards their placeholder', async () => {
  type PromptInteraction = {
    prompt: (request: { type: 'text'; message: string; placeholder?: string }) => Promise<string>;
  };
  const promptAnswered = createDeferred<string>();
  const formReceived = createDeferred<{
    interactionId: string;
    message: string;
    form: unknown;
  }>();
  sorbetControl.open.mockResolvedValue({
    authentication: {
      methods: async () => [
        {
          providerId: 'github-copilot',
          providerName: 'GitHub Copilot',
          type: 'oauth',
          name: 'GitHub Copilot',
        },
      ],
      login: async ({ interaction }: { interaction: PromptInteraction }) => {
        promptAnswered.resolve(
          await interaction.prompt({
            type: 'text',
            message: 'GitHub Enterprise URL/domain (blank for github.com)',
            placeholder: 'company.ghe.com',
          })
        );
      },
    },
    close: async () => {},
  });
  const manager = new AcpAuthenticationManager(createSilentLogger(), {
    nodeProcess: fakeNodeProcess(vi.fn()),
    resolveLoginShellEnv: async () => ({}),
  });
  const pending = manager.authenticate({
    requestId: 'github-copilot-login',
    cliType: 'builtin',
    agentType: 'sorbet',
    methodId: 'sorbet:github-copilot:oauth',
    onProgress: (event) => {
      if (event.status === 'input-required') {
        formReceived.resolve(event);
      }
    },
  });
  const formEvent = await formReceived.promise;
  expect(formEvent.message).toBe('GitHub Enterprise URL/domain (blank for github.com)');
  expect(formEvent.form).toEqual({
    fields: [
      {
        id: 'value',
        type: 'text',
        label: 'GitHub Enterprise URL/domain (blank for github.com)',
        placeholder: 'company.ghe.com',
        required: false,
      },
    ],
  });
  expect(
    manager.submitAuthenticationInput(
      'github-copilot-login',
      formEvent.interactionId,
      JSON.stringify({ action: 'accept', content: { value: '' } })
    )
  ).toEqual({ success: true, disposition: 'input-accepted' });
  await expect(pending).resolves.toEqual({
    success: true,
    disposition: 'authenticated',
  });
  await expect(promptAnswered.promise).resolves.toBe('');
});

it('rejects an explicit stale Sorbet method instead of choosing another provider', async () => {
  const progress: string[] = [];
  const login = vi.fn();
  sorbetControl.open.mockResolvedValue({
    authentication: {
      methods: async () => [
        { providerId: 'actual-provider', providerName: 'Actual', type: 'oauth', name: 'Sign in' },
      ],
      login,
    },
    close: async () => {},
  });
  const manager = new AcpAuthenticationManager(createSilentLogger(), {
    nodeProcess: fakeNodeProcess(vi.fn()),
    resolveLoginShellEnv: async () => ({}),
  });
  const result = await manager.authenticate({
    requestId: 'stale-sorbet-method',
    cliType: 'builtin',
    agentType: 'sorbet',
    methodId: 'sorbet:stale-provider:oauth',
    onProgress: (event) => {
      progress.push(event.status);
    },
  });
  expect(result.success).toBe(false);
  expect(progress).not.toContain('auth-methods');
  expect(login).not.toHaveBeenCalled();
});

it('waits for fresh custom endpoint discovery before completing authentication', async () => {
  const entered = Promise.withResolvers<void>();
  const discovered = Promise.withResolvers<void>();
  const progress: string[] = [];
  sorbetControl.open.mockResolvedValue({
    authentication: {
      methods: async () => [
        {
          providerId: 'custom-endpoint',
          providerName: 'Gateway',
          type: 'api_key',
          name: 'API key',
        },
      ],
      login: async () => {},
    },
    providers: {
      listCustom: async () => [{ id: 'custom-endpoint', models: [] }],
      refresh: async (options: { providers: string[] }) => {
        expect(options.providers).toEqual(['custom-endpoint']);
        entered.resolve();
        await discovered.promise;
      },
    },
    close: async () => {},
  });
  const manager = new AcpAuthenticationManager(createSilentLogger(), {
    nodeProcess: fakeNodeProcess(vi.fn()),
    resolveLoginShellEnv: async () => ({}),
  });
  const pending = manager.authenticate({
    requestId: 'custom-discovery',
    cliType: 'builtin',
    agentType: 'sorbet',
    methodId: 'sorbet:custom-endpoint:api_key',
    onProgress: (event) => {
      progress.push(event.status);
    },
  });
  await entered.promise;
  expect(progress).not.toContain('authenticated');
  discovered.resolve();
  expect(await pending).toMatchObject({ success: true, disposition: 'authenticated' });
  expect(progress).toContain('authenticated');
});

describe('MiniMax Code bridged ACP authentication', () => {
  type MiniMaxProxyModule = {
    MiniMaxCodeAcpProxy: new (options: {
      authBridge: unknown;
      onAsyncOutput: (output: { toClient: unknown[]; toRuntime: unknown[] }) => void;
    }) => {
      handleClient: (message: unknown) => { toClient: unknown[]; toRuntime: unknown[] };
      handleRuntime: (message: unknown) => { toClient: unknown[]; toRuntime: unknown[] };
    };
  };

  type MiniMaxAuthModule = {
    MiniMaxAuthBridge: new (options: {
      runtime: { command: string; prefixArgs: readonly string[]; source: 'env' };
      env?: NodeJS.ProcessEnv;
      platform: NodeJS.Platform;
      spawnImpl: (...args: never[]) => ChildProcess;
    }) => unknown;
  };

  async function wireMiniMaxBridgedAdapter(
    spawnImpl: (...args: never[]) => ChildProcess
  ): Promise<{ child: ChildProcess; upstreamAuthMethods: string[] }> {
    const proxyUrl = new URL(
      '../../../../packages/acp-extension-minimax-code/dist/proxy.js',
      import.meta.url
    ).href;
    const authUrl = new URL(
      '../../../../packages/acp-extension-minimax-code/dist/auth.js',
      import.meta.url
    ).href;
    const [{ MiniMaxCodeAcpProxy }, { MiniMaxAuthBridge }] = (await Promise.all([
      import(/* @vite-ignore */ proxyUrl),
      import(/* @vite-ignore */ authUrl),
    ])) as [MiniMaxProxyModule, MiniMaxAuthModule];

    const child = createFakeChild();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = new PassThrough();

    const upstreamAuthMethods: string[] = [];
    const dispatch = (output: { toClient: unknown[]; toRuntime: unknown[] }) => {
      for (const message of output.toClient) {
        stdout.write(`${JSON.stringify(message)}\n`);
      }
      for (const message of output.toRuntime) {
        const msg = message as { id?: string | number; method?: string; params?: unknown };
        if (msg.method === 'initialize' && msg.id !== undefined) {
          dispatch(
            proxy.handleRuntime({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
            })
          );
        } else if (msg.method === 'authenticate' && msg.id !== undefined) {
          const methodId = (msg.params as { methodId?: string } | undefined)?.methodId;
          if (methodId) upstreamAuthMethods.push(methodId);
          dispatch(proxy.handleRuntime({ jsonrpc: '2.0', id: msg.id, result: {} }));
        }
      }
    };

    const authBridge = new MiniMaxAuthBridge({
      runtime: { command: '/test/mcode', prefixArgs: [], source: 'env' },
      env: { PATH: '/usr/bin' },
      platform: 'linux',
      spawnImpl,
    });
    const proxy = new MiniMaxCodeAcpProxy({ authBridge, onAsyncOutput: dispatch });

    let buffer = '';
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          dispatch(proxy.handleClient(JSON.parse(line)));
        }
        newlineIndex = buffer.indexOf('\n');
      }
    });

    return { child, upstreamAuthMethods };
  }

  it('completes MiniMax Code OAuth device login through ACP SDK elicitation validation', async () => {
    const loginChild = createFakeChild();
    loginChild.stdout = new PassThrough();
    loginChild.stderr = new PassThrough();

    const { child, upstreamAuthMethods } = await wireMiniMaxBridgedAdapter((() => {
      queueMicrotask(() => {
        loginChild.stderr?.write(
          '\x1b[1mOpen:\x1b[0m \x1b[36mhttps://account.minimax.cn/oauth2/device\x1b[0m\n\x1b[1mCode:\x1b[0m ABCD-5678\nWaiting for authorization...\n'
        );
      });
      return loginChild;
    }) as (...args: never[]) => ChildProcess);

    const authorizationReceived = createDeferred<{
      interactionId: string;
      authorizationUrl?: string;
      userCode?: string;
    }>();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });

    const authentication = manager.authenticate({
      requestId: 'auth-minimax-oauth',
      cliType: 'custom',
      agentType: 'minimax',
      customAcp: { command: '/test/minimax-acp', args: [] },
      methodId: 'minimax-code-login',
      onProgress: (event) => {
        if (event.status === 'authorization' && event.interactionId) {
          authorizationReceived.resolve({
            interactionId: event.interactionId,
            authorizationUrl: event.authorizationUrl,
            userCode: event.userCode,
          });
        }
      },
    });

    const authEvent = await authorizationReceived.promise;
    expect(authEvent.authorizationUrl).toBe('https://account.minimax.cn/oauth2/device');
    expect(authEvent.userCode).toBe('ABCD-5678');

    expect(
      manager.submitAuthenticationInput(
        'auth-minimax-oauth',
        authEvent.interactionId,
        JSON.stringify({ action: 'accept' })
      )
    ).toEqual({ success: true, disposition: 'input-accepted' });
    loginChild.emit('close', 0, null);

    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
    expect(upstreamAuthMethods).toEqual(['minimax-code-login']);
  });

  it('completes MiniMax Code API-key sign-in through ACP SDK elicitation validation', async () => {
    const helperChild = createFakeChild();
    const helperStdin = new PassThrough();
    const helperStdout = new PassThrough();
    helperChild.stdin = helperStdin;
    helperChild.stdout = helperStdout;
    helperChild.stderr = new PassThrough();
    helperStdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id === 1) {
          helperStdout.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })}\n`
          );
        } else if (msg.id === 2) {
          helperStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} })}\n`);
        }
      }
    });

    let capturedHelperEnv: NodeJS.ProcessEnv | undefined;
    const { child, upstreamAuthMethods } = await wireMiniMaxBridgedAdapter(((
      _command: string,
      _args: readonly string[],
      options?: { env?: NodeJS.ProcessEnv }
    ) => {
      capturedHelperEnv = options?.env;
      return helperChild;
    }) as (...args: never[]) => ChildProcess);

    const formReceived = createDeferred<{
      interactionId: string;
      fields: ReadonlyArray<{ id: string; type: string; required?: boolean }>;
    }>();
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      nodeProcess: fakeNodeProcess(vi.fn(() => child)),
      resolveLoginShellEnv: async () => ({}),
    });

    const authentication = manager.authenticate({
      requestId: 'auth-minimax-api-key',
      cliType: 'custom',
      agentType: 'minimax',
      customAcp: { command: '/test/minimax-acp', args: [] },
      methodId: 'minimax-code-api-key',
      onProgress: (event) => {
        if (event.status === 'input-required' && event.interactionId && event.form) {
          formReceived.resolve({
            interactionId: event.interactionId,
            fields: event.form.fields,
          });
        }
      },
    });

    const formEvent = await formReceived.promise;
    expect(formEvent.fields).toEqual([
      expect.objectContaining({ id: 'apiKey', type: 'secret', required: true }),
    ]);

    expect(
      manager.submitAuthenticationInput(
        'auth-minimax-api-key',
        formEvent.interactionId,
        JSON.stringify({ action: 'accept', content: { apiKey: 'sk-minimax-secret' } })
      )
    ).toEqual({ success: true, disposition: 'input-accepted' });

    await expect(authentication).resolves.toEqual({
      success: true,
      disposition: 'authenticated',
    });
    expect(capturedHelperEnv?.MCODE_PROVIDER_API_KEY).toBe('sk-minimax-secret');
    expect(upstreamAuthMethods).toEqual(['minimax-code-login']);
  });

  it('recognizes Claude-magpie as authenticated without native OAuth credentials, withholds raw stdout from retained progress, and holds the agent slot until childless cancel cleanup completes', async () => {
    await expect(
      probeBuiltinAuthentication({
        cliType: 'builtin',
        agentType: 'claude',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' },
        magpieGatewayUrl: 'http://127.0.0.1:3425',
        logger: createSilentLogger(),
      })
    ).resolves.toEqual({ status: 'authenticated' });

    // Childless Sorbet control authentication holds the running slot until async close finishes,
    // and never emits raw unredacted status: 'output' events to retained onProgress.
    let releaseClose!: () => void;
    let markAuthEntered!: () => void;
    const authEntered = new Promise<void>((resolve) => {
      markAuthEntered = resolve;
    });
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    sorbetControl.open.mockImplementationOnce(async () => ({
      authentication: {
        methods: async () => [
          {
            providerId: 'anthropic',
            providerName: 'Anthropic',
            type: 'oauth',
            name: 'OAuth',
          },
        ],
        login: async ({
          interaction,
          signal,
        }: {
          interaction: { notify: (e: { type: 'info'; message: string }) => void };
          signal?: AbortSignal;
        }) => {
          interaction.notify({ type: 'info', message: 'Bearer sk-live-secret-token-value' });
          markAuthEntered();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('aborted', 'AbortError')),
              {
                once: true,
              }
            );
          });
        },
      },
      providers: {
        listCustom: async () => [],
      },
      close: async () => {
        await closeGate;
      },
    }));

    const progressEvents: Array<{ status: string; message?: string }> = [];
    const manager = new AcpAuthenticationManager(createSilentLogger(), {
      resolveLoginShellEnv: async () => ({}),
    });
    const firstRun = manager.authenticate({
      requestId: 'sorbet-slot-1',
      cliType: 'builtin',
      agentType: 'sorbet',
      methodId: 'sorbet:anthropic:oauth',
      onProgress: (event) =>
        progressEvents.push({
          status: event.status,
          message: 'message' in event ? event.message : undefined,
        }),
    });
    await authEntered;

    expect(manager.cancel('sorbet-slot-1')).toEqual({
      success: true,
      disposition: 'cancelled',
    });
    // While closeGate is still pending, a second run on the same agent slot must be rejected!
    await expect(
      manager.authenticate({
        requestId: 'sorbet-slot-2',
        cliType: 'builtin',
        agentType: 'sorbet',
        methodId: 'sorbet:anthropic:oauth',
      })
    ).resolves.toEqual({
      success: false,
      disposition: 'error',
      error: expect.stringContaining('already running'),
    });

    releaseClose();
    await expect(firstRun).resolves.toMatchObject({ disposition: 'cancelled' });
    expect(progressEvents.some((e) => e.status === 'output')).toBe(false);
    expect(JSON.stringify(progressEvents)).not.toContain('sk-live-secret-token-value');
  });

  it('does not purge npx cache or restart interactive auth when OAuth/login fails with ECONNRESET after ACP initialize', async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), 'lody-auth-npx-post-init-'));
    try {
      const spawnProcess = vi.fn(() => {
        const child = createFakeChild();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        child.stdin = stdin;
        child.stdout = stdout;
        child.stderr = stderr;
        stdin.on('data', (chunk: Buffer) => {
          for (const line of chunk.toString().split('\n').filter(Boolean)) {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === 'initialize') {
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    authMethods: [{ id: 'oauth', name: 'OAuth', description: 'Sign in' }],
                  },
                })}\n`
              );
            } else if (msg.method === 'authenticate') {
              stderr.write('Error: read ECONNRESET while contacting OAuth endpoint\n');
              stdout.write(
                `${JSON.stringify({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32000, message: 'read ECONNRESET' },
                })}\n`
              );
            }
          }
        });
        return child;
      });

      const manager = new AcpAuthenticationManager(createSilentLogger(), {
        nodeProcess: fakeNodeProcess(spawnProcess),
        resolveLoginShellEnv: async () => ({ npm_config_cache: cacheDir }),
      });

      const result = await manager.authenticate({
        requestId: 'auth-cold-npx-post-init-econnreset',
        cliType: 'custom',
        agentType: 'deepseek',
        customAcp: {
          command: 'npx',
          args: ['-y', '@acme/auth-acp@1.0.0'],
          env: { npm_config_cache: cacheDir },
        },
        methodId: 'oauth',
      });

      expect(result.success).toBe(false);
      expect(result.disposition).toBe('error');
      expect(spawnProcess).toHaveBeenCalledTimes(1);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});
