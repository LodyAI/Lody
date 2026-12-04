import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  platformKind: 'cloud' as 'cloud' | 'local',
  preflightCalls: 0,
  loginWithAuthCalls: 0,
  startedWithArgs: [] as string[][],
  exitCodes: [] as number[],
}));

vi.mock('@/lib/cli-platform', () => ({
  getCliPlatformKind: () => state.platformKind,
}));
vi.mock('@lody/shared/node/local-cli-host-lease', () => ({
  inspectLocalCliHost: async () => null,
}));
vi.mock('@lody/cli-supervisor', () => ({
  fetchCliRuntimeState: async () => null,
}));
vi.mock('@/lib/local-probe-health', () => ({
  fetchLocalProbeHealth: async () => null,
}));
vi.mock('@/lib/auth', () => ({
  AuthClient: class {},
  performLoginWithAuthCredential: async () => {
    state.loginWithAuthCalls += 1;
    return { success: true };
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
    return {
      status: 'authenticated',
      user: { id: 'u1', name: 'User', email: 'u@example.com' },
    };
  },
}));
vi.mock('./daemon-shared', () => ({
  LODY_LOG_DIR: '/tmp/lody-logs',
  readPidFileRecord: () => null,
  spawnDaemonRunnerAndAwaitReady: async (args: string[]) => {
    state.startedWithArgs.push(args);
    return { status: 'ready', pid: 12345, instanceId: 'inst-1' };
  },
  stopDaemonProcess: async () => ({ status: 'not_running' }),
}));

describe('daemon start --paired-workspace', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    state.platformKind = 'cloud';
    state.preflightCalls = 0;
    state.loginWithAuthCalls = 0;
    state.startedWithArgs = [];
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
    expect(state.loginWithAuthCalls).toBe(0);
    expect(state.startedWithArgs).toEqual([]);
    expect(state.exitCodes).toEqual([1]);
    expect(errorSpy).toHaveBeenCalledWith(
      'Paired workspace mode requires cloud composition and cannot use account authentication.'
    );
  });
});
