import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  platformKind: 'cloud' as 'cloud' | 'local',
  preflightCalls: 0,
  preflightResult: {
    status: 'authenticated' as const,
    user: { id: 'u1', name: 'User', email: 'u@example.com' },
  } as
    | { status: 'authenticated'; user: { id: string; name: string; email: string } }
    | { status: 'failed'; reason: 'backend_unreachable'; message: string },
  loginWithAuthCalls: [] as Array<{ credential: string; machineName?: string }>,
  loginWithAuthSuccess: true,
  startedWithArgs: [] as string[][],
  stopCalls: 0,
  priorPidRecord: null as {
    version: 1;
    pid: number;
    instanceId: string;
    controlToken: string;
    startedAtMs: number;
    startArgs?: string[];
  } | null,
  exitCodes: [] as number[],
}));

vi.mock('@/lib/cli-platform', () => ({
  getCliPlatformKind: () => state.platformKind,
}));
vi.mock('@lody/shared/node/local-cli-host-lease', () => ({
  inspectLocalCliHost: async () => null,
}));
vi.mock('@lody/shared/node/local-cli-worker-lease', () => ({
  isLocalCliWorkerAlive: async () => false,
}));
vi.mock('@lody/cli-supervisor', () => ({
  fetchCliRuntimeState: async () => null,
}));
vi.mock('@/lib/local-probe-health', () => ({
  fetchLocalProbeHealth: async () => null,
}));
vi.mock('@/lib/auth', () => ({
  AuthClient: class {},
  performLoginWithAuthCredential: async (
    _client: unknown,
    _logger: unknown,
    opts: { credential: string; machineName?: string }
  ) => {
    state.loginWithAuthCalls.push(opts);
    return state.loginWithAuthSuccess
      ? { success: true }
      : { success: false, error: 'invalid credential' };
  },
}));
vi.mock('@/instrument', () => ({
  flushTelemetry: async () => {},
}));
vi.mock('./analytics-events', () => ({
  captureDaemonEvent: () => {},
}));
vi.mock('@/utils/logger', () => ({
  createHybridLogger: () => {},
  getLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));
vi.mock('./daemon-auth-preflight', () => ({
  ensureDaemonBackendAuth: async () => {
    state.preflightCalls += 1;
    return state.preflightResult;
  },
}));
vi.mock('./daemon-shared', () => ({
  LODY_LOG_DIR: '/tmp/lody-logs',
  readPidFileRecord: () => state.priorPidRecord,
  spawnDaemonRunnerAndAwaitReady: async (args: string[]) => {
    state.startedWithArgs.push(args);
    return { status: 'ready', pid: 12345, instanceId: 'inst-1' };
  },
  stopDaemonProcess: async () => {
    state.stopCalls += 1;
    return { status: 'not_running' };
  },
}));

describe('daemon start --paired-workspace', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    state.platformKind = 'cloud';
    state.preflightCalls = 0;
    state.preflightResult = {
      status: 'authenticated',
      user: { id: 'u1', name: 'User', email: 'u@example.com' },
    };
    state.loginWithAuthCalls = [];
    state.loginWithAuthSuccess = true;
    state.startedWithArgs = [];
    state.stopCalls = 0;
    state.priorPidRecord = null;
    state.exitCodes = [];
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      state.exitCodes.push(code ?? 0);
      return undefined as never;
    }) as never);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errorSpy.mockRestore();
    logSpy.mockRestore();
    process.exitCode = undefined;
  });

  it('skips ordinary backend auth preflight and forwards --paired-workspace to the daemon runner', async () => {
    const { daemonCommand } = await import('./daemon');

    await daemonCommand.parseAsync(['start', '--paired-workspace', 'acct-1/ws-1'], {
      from: 'user',
    });

    expect(state.preflightCalls).toBe(0);
    expect(state.startedWithArgs).toEqual([['--paired-workspace', 'acct-1/ws-1']]);
    expect(state.exitCodes).toEqual([0]);
  });

  it('rejects combining --paired-workspace with --auth before login or spawn', async () => {
    const { daemonCommand } = await import('./daemon');

    await daemonCommand.parseAsync(
      ['start', '--paired-workspace', 'acct-1/ws-1', '--auth', 'secret-token'],
      { from: 'user' }
    );

    expect(state.preflightCalls).toBe(0);
    expect(state.loginWithAuthCalls).toEqual([]);
    expect(state.startedWithArgs).toEqual([]);
    expect(state.exitCodes).toEqual([1]);
    expect(errorSpy).toHaveBeenCalledWith(
      'Paired workspace mode requires cloud composition and cannot use account authentication.'
    );
  });

  it('consumes --auth in foreground during restart without forwarding it to runner argv', async () => {
    state.priorPidRecord = {
      version: 1,
      pid: 999,
      instanceId: 'old-inst',
      controlToken: 'tok',
      startedAtMs: 1,
      startArgs: ['--machine-name', 'build-box', '--debug'],
    };
    const { daemonCommand } = await import('./daemon');

    await daemonCommand.parseAsync(['restart', '--auth', 'SECRET'], { from: 'user' });

    expect(state.loginWithAuthCalls).toEqual([{ credential: 'SECRET', machineName: 'build-box' }]);
    expect(state.preflightCalls).toBe(0);
    expect(state.stopCalls).toBe(1);
    expect(state.startedWithArgs).toEqual([['--machine-name', 'build-box', '--debug']]);
    expect(state.exitCodes).toEqual([0]);
  });

  it('aborts restart before stopping the running daemon if auth preflight fails', async () => {
    state.loginWithAuthSuccess = false;
    const { daemonCommand } = await import('./daemon');

    await daemonCommand.parseAsync(['restart', '--auth', 'BAD_SECRET'], { from: 'user' });

    expect(state.stopCalls).toBe(0);
    expect(state.startedWithArgs).toEqual([]);
    expect(state.exitCodes).toEqual([1]);
  });

  it('runs backend auth preflight on restart unless --paired-workspace or --skip-auth-check is used', async () => {
    state.preflightResult = {
      status: 'failed',
      reason: 'backend_unreachable',
      message: 'offline',
    };
    const { daemonCommand } = await import('./daemon');

    await daemonCommand.parseAsync(['restart'], { from: 'user' });

    expect(state.preflightCalls).toBe(1);
    expect(state.stopCalls).toBe(0);
    expect(state.startedWithArgs).toEqual([]);
    expect(state.exitCodes).toEqual([1]);
  });
});
