import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliRuntimeState } from '@lody/shared/electron-ipc';
import { FakeProcessTable } from '@lody/shared/node/process-testing';
import { CliSupervisor } from './supervisor';
import type { CliRunResult, LaunchHandle, PreparedLaunch, SupervisorOptions } from './types';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createRun(pid: number): {
  handle: LaunchHandle;
  child: ChildProcess;
  requestShutdown: ReturnType<typeof vi.fn>;
  exit: (result: CliRunResult) => void;
  rejectResult: (error: unknown) => void;
  confirmExit: (code?: number | null) => void;
} {
  const result = deferred<CliRunResult>();
  const requestShutdown = vi.fn();
  const child = Object.assign(new EventEmitter(), {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    kill: () => true,
  }) as unknown as ChildProcess;
  return {
    handle: { child, result: result.promise, requestShutdown },
    child,
    requestShutdown,
    exit: (runResult) => {
      if (runResult.code === null) {
        Object.assign(child, { signalCode: 'SIGTERM' as NodeJS.Signals });
      } else {
        Object.assign(child, { exitCode: runResult.code });
      }
      result.resolve(runResult);
      child.emit('exit', runResult.code, child.signalCode);
      child.emit('close', runResult.code, child.signalCode);
    },
    rejectResult: (error) => result.reject(error),
    confirmExit: (code = 1) => {
      if (code === null) {
        Object.assign(child, { signalCode: 'SIGTERM' as NodeJS.Signals });
      } else {
        Object.assign(child, { exitCode: code });
      }
      child.emit('exit', code, child.signalCode);
      child.emit('close', code, child.signalCode);
    },
  };
}

/**
 * A launch whose child lives in the fake OS process table, so termination is
 * observed as process state rather than as calls on a mock.
 */
function spawnTableRun(
  table: FakeProcessTable,
  options: {
    ignores?: NodeJS.Signals[];
    processGroup?: boolean;
    requestShutdown?: () => Promise<void>;
  } = {}
): {
  handle: LaunchHandle;
  child: ChildProcess;
  pid: number;
  requestShutdown: ReturnType<typeof vi.fn>;
} {
  table.queueSpawn({ ignores: options.ignores });
  const child = table.api.spawn('lody', ['start'], { detached: options.processGroup === true });
  const result = new Promise<CliRunResult>((resolve) => {
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) =>
      resolve({ code, signal, stdout: '', stderr: '' })
    );
  });
  const requestShutdown = vi.fn(options.requestShutdown ?? (async () => {}));
  return {
    handle: { child, result, requestShutdown, processGroup: options.processGroup },
    child,
    pid: child.pid as number,
    requestShutdown,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

function createSupervisor(
  prepareLaunch: SupervisorOptions['prepareLaunch'],
  overrides: Partial<SupervisorOptions> = {}
): CliSupervisor {
  return new CliSupervisor({
    prepareLaunch,
    decideExit: (result) => ({
      action: 'retry',
      countFailure: true,
      message: `exit:${result.code}`,
    }),
    fetchRuntimeState: vi.fn(async () => null),
    probeIntervalMs: 60_000,
    probeTimeoutMs: 1,
    minRetryMs: 1_000,
    maxRetryMs: 1_000,
    retryJitterFraction: 0,
    ...overrides,
  });
}

describe('CliSupervisor lifecycle actor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('observes an external runtime without acquiring ownership or launching', async () => {
    const externalRuntime: CliRuntimeState = {
      schemaVersion: 1,
      phase: 'running',
      startupStage: 'ready',
      machineId: 'machine-external',
      pid: 4242,
      updatedAtMs: 1,
      issues: [],
    };
    const prepareLaunch = vi.fn(async () => ({ spawn: vi.fn() }));
    const acquire = vi.fn(async () => ({ status: 'acquired' as const }));
    const inspect = vi.fn(async () => ({
      instanceId: 'foreground-host',
      pid: externalRuntime.pid,
      mode: 'foreground' as const,
    }));
    const supervisor = createSupervisor(prepareLaunch, {
      fetchRuntimeState: vi.fn(async () => externalRuntime),
      ownership: { acquire, inspect, release: vi.fn() },
    });

    supervisor.startProbing();
    await flushMicrotasks();

    expect(prepareLaunch).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(inspect).toHaveBeenCalledOnce();
    const state = supervisor.getState();
    expect(state.desiredState).toBe('stopped');
    expect(state.phase).toBe('running');
    expect(state.runtime?.machineId).toBe('machine-external');
    expect(state.runtimeOwnership).toBe('external');

    await supervisor.stop();
  });

  it('never spawns a preparation that completes after stop invalidates its generation', async () => {
    const pendingPreparation = deferred<PreparedLaunch>();
    const spawn = vi.fn();
    const supervisor = createSupervisor(async () => await pendingPreparation.promise);

    const started = supervisor.start();
    await flushMicrotasks();
    const stopped = supervisor.stop();
    pendingPreparation.resolve({ spawn });

    await Promise.all([started, stopped]);
    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.getState().phase).toBe('stopped');
    expect(supervisor.getActiveChild()).toBeNull();
  });

  it('does not let an uncooperative preparation block stop', async () => {
    const pendingPreparation = deferred<PreparedLaunch>();
    const supervisor = createSupervisor(async () => await pendingPreparation.promise);

    const started = supervisor.start();
    await flushMicrotasks();
    await supervisor.stop();

    expect(supervisor.getState().phase).toBe('stopped');
    pendingPreparation.resolve({ spawn: vi.fn() });
    await started;
  });

  it('releases a late ownership acquisition after stop invalidates its generation', async () => {
    const acquisition = deferred<{ status: 'acquired' }>();
    const release = vi.fn();
    const spawn = vi.fn();
    const supervisor = createSupervisor(async () => ({ spawn }), {
      ownership: {
        acquire: async () => await acquisition.promise,
        release,
      },
    });

    const started = supervisor.start();
    await flushMicrotasks();
    const stopped = supervisor.stop();
    acquisition.resolve({ status: 'acquired' });

    await Promise.all([started, stopped]);
    expect(release).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('acquires host ownership before its first runtime probe', async () => {
    const order: string[] = [];
    const run = createRun(99);
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      ownership: {
        acquire: async () => {
          order.push('ownership');
          return { status: 'acquired' };
        },
        release: vi.fn(),
      },
      fetchRuntimeState: vi.fn(async () => {
        order.push('probe');
        return null;
      }),
    });

    await supervisor.start();
    expect(order.slice(0, 2)).toEqual(['ownership', 'probe']);

    const stopped = supervisor.stop();
    await flushMicrotasks();
    run.exit({ code: 0, stdout: '', stderr: '' });
    await stopped;
  });

  it('waits for an unowned runtime to exit instead of going fatal, then launches', async () => {
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 100,
      updatedAtMs: 1,
      issues: [],
    };
    const replacement = createRun(102);
    const release = vi.fn();
    const fetchRuntimeState = vi.fn().mockResolvedValueOnce(runtime).mockResolvedValue(null);
    const spawn = vi.fn(() => replacement.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        release,
      },
      fetchRuntimeState,
    });

    await supervisor.start();

    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.getState().phase).not.toBe('fatal');
    expect(supervisor.getState().message).toContain('without Local Host ownership');
    expect(supervisor.getState().retryInMs).toBe(1_000);
    expect(release).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    expect(spawn).toHaveBeenCalledOnce();
    expect(supervisor.getActiveChild()).toBe(replacement.child);

    const stopped = supervisor.stop();
    await flushMicrotasks();
    replacement.exit({ code: 0, stdout: '', stderr: '' });
    await stopped;
    expect(release).toHaveBeenCalledOnce();
  });

  it('keeps waiting when an unowned runtime appears during an owned retry delay', async () => {
    const first = createRun(100);
    const second = createRun(103);
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 101,
      updatedAtMs: 1,
      issues: [],
    };
    const fetchRuntimeState = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(runtime)
      .mockResolvedValue(null);
    const spawn = vi
      .fn<() => LaunchHandle>()
      .mockReturnValueOnce(first.handle)
      .mockReturnValueOnce(second.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        release: vi.fn(),
      },
      fetchRuntimeState,
      probeIntervalMs: 500,
      minRetryMs: 1_000,
      maxRetryMs: 1_000,
    });

    await supervisor.start();
    first.exit({ code: 1, stdout: '', stderr: 'crash' });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(500);

    expect(supervisor.getState().phase).not.toBe('fatal');
    expect(supervisor.getState().message).toContain('without Local Host ownership');
    expect(spawn).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(500);
    await flushMicrotasks();

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(second.child);
  });

  it('start() clears a fatal verdict and begins a new generation', async () => {
    const first = createRun(901);
    const second = createRun(902);
    const spawn = vi
      .fn<() => LaunchHandle>()
      .mockReturnValueOnce(first.handle)
      .mockReturnValueOnce(second.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      decideExit: (result) =>
        result.code === 44
          ? { action: 'fatal', message: 'auth failed' }
          : { action: 'retry', countFailure: true },
    });

    await supervisor.start();
    first.exit({ code: 44, stdout: '', stderr: '' });
    await flushMicrotasks();
    expect(supervisor.getState().phase).toBe('fatal');

    await supervisor.start();
    expect(supervisor.getState().phase).not.toBe('fatal');
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(second.child);

    const stopped = supervisor.stop();
    await flushMicrotasks();
    second.exit({ code: 0, stdout: '', stderr: '' });
    await stopped;
  });

  it('does not resolve stop or launch a replacement before the old child exits', async () => {
    const first = createRun(101);
    const second = createRun(102);
    const spawn = vi
      .fn<() => LaunchHandle>()
      .mockReturnValueOnce(first.handle)
      .mockReturnValueOnce(second.handle);
    const supervisor = createSupervisor(async () => ({ spawn }));

    await supervisor.start();
    const stopped = supervisor.stop();
    const restarted = supervisor.start();
    let stopResolved = false;
    void stopped.then(() => {
      stopResolved = true;
    });
    await flushMicrotasks();

    expect(first.requestShutdown).toHaveBeenCalledOnce();
    expect(stopResolved).toBe(false);
    expect(spawn).toHaveBeenCalledTimes(1);

    first.exit({ code: 0, stdout: '', stderr: '' });
    await stopped;
    await restarted;

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(second.child);
  });

  it('does not treat an early result rejection as process exit', async () => {
    const first = createRun(151);
    const second = createRun(152);
    const spawn = vi
      .fn<() => LaunchHandle>()
      .mockReturnValueOnce(first.handle)
      .mockReturnValueOnce(second.handle);
    const supervisor = createSupervisor(async () => ({ spawn }));

    await supervisor.start();
    first.rejectResult(new Error('transient child error event'));
    await flushMicrotasks();

    expect(supervisor.getActiveChild()).toBe(first.child);
    expect(spawn).toHaveBeenCalledOnce();

    first.confirmExit(1);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(second.child);
  });

  it('finishes quit immediately when the CLI exits at three seconds of a ten second grace', async () => {
    const table = new FakeProcessTable();
    const run = spawnTableRun(table);
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      terminationGraceMs: 10_000,
      processOptions: { nodeProcess: table.api },
    });
    await supervisor.start();
    const stopped = supervisor.stop();
    await vi.advanceTimersByTimeAsync(3_000);
    table.exitOnItsOwn(run.pid);
    await vi.advanceTimersByTimeAsync(20);
    await stopped;
    expect(supervisor.getState().phase).toBe('stopped');
    expect(table.isAlive(run.pid)).toBe(false);
  });

  it('escalates an unanswered graceful shutdown to SIGKILL and waits for the real exit', async () => {
    const table = new FakeProcessTable();
    const run = spawnTableRun(table, { ignores: ['SIGTERM'], processGroup: true });
    const descendant = table.addDescendant(run.pid, { ignores: ['SIGTERM'] });
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      terminationGraceMs: 1_000,
      forceKillWaitMs: 500,
      processOptions: { nodeProcess: table.api },
    });

    await supervisor.start();
    const stopped = supervisor.stop();
    await vi.advanceTimersByTimeAsync(999);
    // The shutdown request was accepted, so no signal preempts the drain.
    expect(run.requestShutdown).toHaveBeenCalledOnce();
    expect(table.isAlive(run.pid)).toBe(true);
    expect(supervisor.getState().phase).toBe('stopping');

    await vi.advanceTimersByTimeAsync(1);
    expect(table.isAlive(run.pid)).toBe(false);
    expect(table.isAlive(descendant)).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    await stopped;
    expect(supervisor.getState()).toMatchObject({ phase: 'stopped', lastExitCode: null });
  });

  it('falls back to SIGTERM when the shutdown channel fails', async () => {
    const table = new FakeProcessTable();
    const run = spawnTableRun(table, {
      requestShutdown: async () => {
        throw new Error('IPC channel closed');
      },
    });
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      terminationGraceMs: 30_000,
      processOptions: { nodeProcess: table.api },
    });

    await supervisor.start();
    const stopped = supervisor.stop();
    await flushMicrotasks();
    await stopped;

    expect(table.delivered).toEqual([{ target: run.pid, signal: 'SIGTERM' }]);
    expect(supervisor.getState().phase).toBe('stopped');
  });

  it('turns fatal and keeps the run when the child survives SIGKILL', async () => {
    const table = new FakeProcessTable();
    const run = spawnTableRun(table, { ignores: ['SIGTERM', 'SIGKILL'] });
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      terminationGraceMs: 1_000,
      forceKillWaitMs: 500,
      processOptions: { nodeProcess: table.api },
    });

    await supervisor.start();
    const stopped = supervisor.stop();
    const failure = expect(stopped).rejects.toThrow(
      `CLI process ${run.pid} did not exit after SIGKILL`
    );
    await vi.advanceTimersByTimeAsync(1_600);
    await failure;

    expect(table.isAlive(run.pid)).toBe(true);
    expect(supervisor.getActiveChild()).toBe(run.child);
    expect(supervisor.getState()).toMatchObject({
      phase: 'stopping',
      message: expect.stringContaining('did not exit after SIGKILL'),
    });

    // A retry re-sends SIGKILL at once instead of waiting out another grace period.
    const retry = supervisor.stop();
    const retryFailure = expect(retry).rejects.toThrow('did not exit after SIGKILL');
    await vi.advanceTimersByTimeAsync(600);
    await retryFailure;
  });

  it('retries termination of a group member that survived SIGKILL after its leader exited', async () => {
    const table = new FakeProcessTable();
    const run = spawnTableRun(table, { ignores: ['SIGTERM'], processGroup: true });
    const descendant = table.addDescendant(run.pid, { ignores: ['SIGTERM', 'SIGKILL'] });
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      terminationGraceMs: 1_000,
      forceKillWaitMs: 500,
      processOptions: { nodeProcess: table.api },
    });

    await supervisor.start();
    const first = supervisor.stop();
    const firstFailure = expect(first).rejects.toThrow('did not exit after SIGKILL');
    await vi.advanceTimersByTimeAsync(1_600);
    await firstFailure;
    expect(table.isAlive(run.pid)).toBe(false);
    expect(table.isAlive(descendant)).toBe(true);

    // The leader is gone, but the group is not released: a retry must not report success.
    const second = supervisor.stop();
    const secondFailure = expect(second).rejects.toThrow('did not exit after SIGKILL');
    // An already escalated run goes straight to SIGKILL instead of a second grace period.
    await vi.advanceTimersByTimeAsync(600);
    await secondFailure;

    table.exitOnItsOwn(descendant);
    const third = supervisor.stop();
    await vi.advanceTimersByTimeAsync(600);
    await third;
    expect(supervisor.getState().phase).toBe('stopped');
  });

  it('cancels an in-progress preparation before restart and spawns only the new generation', async () => {
    const firstPreparation = deferred<PreparedLaunch>();
    const oldSpawn = vi.fn();
    const replacement = createRun(302);
    const prepareLaunch = vi
      .fn<SupervisorOptions['prepareLaunch']>()
      .mockImplementationOnce(async () => await firstPreparation.promise)
      .mockResolvedValueOnce({ spawn: () => replacement.handle });
    const supervisor = createSupervisor(prepareLaunch);

    const started = supervisor.start();
    await flushMicrotasks();
    const restarted = supervisor.restart();
    firstPreparation.resolve({ spawn: oldSpawn });

    await Promise.all([started, restarted]);
    expect(oldSpawn).not.toHaveBeenCalled();
    expect(prepareLaunch).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(replacement.child);
  });

  it('drops a stale child result after stop-start instead of scheduling a third launch', async () => {
    const first = createRun(401);
    const second = createRun(402);
    const spawn = vi
      .fn<() => LaunchHandle>()
      .mockReturnValueOnce(first.handle)
      .mockReturnValueOnce(second.handle);
    const supervisor = createSupervisor(async () => ({ spawn }));

    await supervisor.start();
    const stopped = supervisor.stop();
    const startedAgain = supervisor.start();
    first.exit({ code: 1, stdout: '', stderr: 'old generation' });
    await Promise.all([stopped, startedAgain]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(second.child);
  });

  it('restarts immediately when the explicit exit policy requests it', async () => {
    const first = createRun(501);
    const second = createRun(502);
    const spawn = vi
      .fn<() => LaunchHandle>()
      .mockReturnValueOnce(first.handle)
      .mockReturnValueOnce(second.handle);
    const decideExit = vi.fn((result: CliRunResult) =>
      result.code === 42
        ? { action: 'restart' as const, message: 'remote restart' }
        : { action: 'retry' as const, countFailure: true }
    );
    const supervisor = createSupervisor(async () => ({ spawn }), { decideExit });

    await supervisor.start();
    first.exit({ code: 42, stdout: '', stderr: '' });
    await flushMicrotasks();

    expect(decideExit).toHaveBeenCalledWith(
      { code: 42, stdout: '', stderr: '' },
      expect.any(AbortSignal)
    );
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(second.child);
  });

  it('uses the specified 1/2/4/8/16/32/60 second crash backoff', async () => {
    const runs = Array.from({ length: 8 }, (_, index) => createRun(550 + index));
    let runIndex = 0;
    const supervisor = new CliSupervisor({
      prepareLaunch: async () => ({ spawn: () => runs[runIndex++]!.handle }),
      decideExit: () => ({ action: 'retry', countFailure: true }),
      fetchRuntimeState: vi.fn(async () => null),
      probeIntervalMs: 1_000_000,
      probeTimeoutMs: 1,
      retryJitterFraction: 0,
    });
    const expectedDelays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000];

    await supervisor.start();
    for (const [index, delay] of expectedDelays.entries()) {
      runs[index]!.exit({ code: 1, stdout: '', stderr: 'crash' });
      await flushMicrotasks();
      expect(supervisor.getState().retryInMs).toBe(delay);
      await vi.advanceTimersByTimeAsync(delay);
      await flushMicrotasks();
      expect(supervisor.getActiveChild()).toBe(runs[index + 1]!.child);
    }
  });

  it.each(['cooldown', 'start', 'stop'] as const)(
    'recovers repeated V8 OOMs through %s without a second host',
    async (recovery) => {
      const first = createRun(580);
      const second = createRun(581);
      const third = createRun(582);
      const fourth = createRun(583);
      const terminal = vi.fn();
      const spawn = vi
        .fn<() => LaunchHandle>()
        .mockReturnValueOnce(first.handle)
        .mockReturnValueOnce(second.handle)
        .mockReturnValueOnce(third.handle)
        .mockReturnValueOnce(fourth.handle);
      const supervisor = createSupervisor(async () => ({ spawn }), {
        healthyRunMs: 500,
        onTerminal: terminal,
        fatalOomWindowMs: 30 * 60_000,
        fatalOomThreshold: 2,
        decideExit: () => ({
          action: 'retry',
          countFailure: true,
          failureClass: 'v8_oom',
          message: 'worker V8 OOM',
        }),
      });

      await supervisor.start();
      await vi.advanceTimersByTimeAsync(600);
      first.exit({
        code: null,
        signal: 'SIGABRT',
        terminationKind: 'v8_oom',
        stdout: '',
        stderr: 'FATAL ERROR: Reached heap limit',
      });
      await flushMicrotasks();
      expect(supervisor.getState().phase).toBe('reconnecting');

      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(600);
      second.exit({
        code: null,
        signal: 'SIGABRT',
        terminationKind: 'v8_oom',
        stdout: '',
        stderr: 'FATAL ERROR: Reached heap limit',
      });
      await flushMicrotasks();

      expect(supervisor.getState()).toMatchObject({
        phase: 'fatal',
        desiredState: 'running',
      });
      expect(supervisor.getState().message).toContain('exhausted its V8 heap 2 times');
      expect(supervisor.getState().retryInMs).toBe(10 * 60_000);
      expect(terminal).not.toHaveBeenCalled();
      if (recovery === 'stop') {
        await supervisor.stop();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(supervisor.getActiveChild()).toBeNull();
        expect(supervisor.getState().phase).toBe('stopped');
        return;
      }
      if (recovery === 'start') await supervisor.start();
      else {
        await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
        expect(supervisor.getActiveChild()).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(supervisor.getActiveChild()).toBe(third.child);
      third.exit({ code: 1, stdout: '', stderr: 'oom again' });
      await flushMicrotasks();
      expect(supervisor.getState().phase).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(supervisor.getActiveChild()).toBe(fourth.child);
      fourth.exit({ code: 1, stdout: '', stderr: 'oom again' });
      await flushMicrotasks();
      expect(supervisor.getState().phase).toBe('fatal');
      expect(supervisor.getState().retryInMs).toBe(10 * 60_000);
      await supervisor.stop();
    }
  );

  it('attaches to a healthy external runtime without claiming or killing it', async () => {
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 601,
      updatedAtMs: 1,
      issues: [],
    };
    const spawn = vi.fn();
    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      fetchRuntimeState: vi.fn(async () => runtime),
    });

    await supervisor.start();

    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.getState().runtimeOwnership).toBe('external');
    expect(supervisor.getState().runtime?.pid).toBe(601);
    await expect(supervisor.restart()).rejects.toThrow('owned by another host');
    await supervisor.stop();
    expect(supervisor.getState().phase).toBe('stopped');
  });

  it('attaches only when the occupied Host identity matches the runtime', async () => {
    const owner = { instanceId: 'daemon-host', pid: 620, mode: 'daemon' as const };
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 621,
      updatedAtMs: 1,
      issues: [],
      supervisor: { ...owner, launchMode: owner.mode },
    };
    const spawn = vi.fn();
    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      ownership: {
        acquire: vi.fn(async () => ({ status: 'occupied' as const, owner })),
        release: vi.fn(),
      },
      fetchRuntimeState: vi.fn(async () => runtime),
    });

    await supervisor.start();

    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.getState().runtimeOwnership).toBe('external');
    expect(supervisor.getState().runtime?.pid).toBe(runtime.pid);
  });

  it('fails closed when the occupied Host identity does not match the runtime', async () => {
    const owner = { instanceId: 'daemon-host', pid: 630, mode: 'daemon' as const };
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 631,
      updatedAtMs: 1,
      issues: [],
      supervisor: {
        instanceId: 'different-host',
        pid: 632,
        launchMode: 'daemon' as const,
      },
    };
    const supervisor = createSupervisor(async () => ({ spawn: vi.fn() }), {
      existingRuntimePolicy: 'attach',
      ownership: {
        acquire: vi.fn(async () => ({ status: 'occupied' as const, owner })),
        release: vi.fn(),
      },
      fetchRuntimeState: vi.fn(async () => runtime),
    });

    await supervisor.start();

    expect(supervisor.getState().runtimeOwnership).toBeUndefined();
    expect(supervisor.getState().message).toContain('identity does not match');
    expect(supervisor.getState().retryInMs).toBe(1_000);
  });

  it('goes fatal on a Host it may not connect to, and tries again on explicit restart', async () => {
    const run = createRun(650);
    const acquire = vi
      .fn<NonNullable<SupervisorOptions['ownership']>['acquire']>()
      .mockResolvedValueOnce({ status: 'inaccessible', description: 'Host refused access' })
      .mockResolvedValueOnce({ status: 'acquired' });
    const spawn = vi.fn(() => run.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      ownership: { acquire, release: vi.fn() },
      fetchRuntimeState: vi.fn(async () => null),
    });

    await supervisor.start();
    expect(supervisor.getState()).toMatchObject({
      phase: 'fatal',
      message: 'Host refused access',
    });
    expect(supervisor.getState().retryInMs).toBeUndefined();

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flushMicrotasks();
    expect(acquire).toHaveBeenCalledOnce();
    expect(spawn).not.toHaveBeenCalled();

    await supervisor.restart();
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(run.child);
  });

  it('reacquires ownership before launching after an attached Host disappears', async () => {
    const owner = { instanceId: 'daemon-host', pid: 640, mode: 'daemon' as const };
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 641,
      updatedAtMs: 1,
      issues: [],
      supervisor: { ...owner, launchMode: owner.mode },
    };
    const replacement = createRun(642);
    const acquire = vi
      .fn<NonNullable<SupervisorOptions['ownership']>['acquire']>()
      .mockResolvedValueOnce({ status: 'occupied', owner })
      .mockResolvedValueOnce({ status: 'acquired' });
    const inspect = vi.fn(async () => null);
    const fetchRuntimeState = vi.fn().mockResolvedValueOnce(runtime).mockResolvedValue(null);
    const spawn = vi.fn(() => replacement.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      ownership: { acquire, inspect, release: vi.fn() },
      fetchRuntimeState,
      probeIntervalMs: 1_000,
    });

    await supervisor.start();
    expect(supervisor.getState().runtimeOwnership).toBe('external');

    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    expect(inspect).toHaveBeenCalledOnce();
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledOnce();
    expect(supervisor.getActiveChild()).toBe(replacement.child);
  });

  it('does not treat a different probe PID as health for its owned child', async () => {
    const run = createRun(701);
    const external = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 799,
      updatedAtMs: 1,
      issues: [],
    };
    const fetchRuntimeState = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(external);
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      existingRuntimePolicy: 'attach',
      fetchRuntimeState,
      probeIntervalMs: 1_000,
    });

    await supervisor.start();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(supervisor.getActiveChild()).toBe(run.child);
    expect(supervisor.getState().runtime).toBeUndefined();
    expect(supervisor.getState().message).toContain('different CLI runtime');
  });

  it('relaunches when an attached external runtime disappears for the full probe threshold', async () => {
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 801,
      updatedAtMs: 1,
      issues: [],
    };
    const replacement = createRun(802);
    const fetchRuntimeState = vi.fn().mockResolvedValueOnce(runtime).mockResolvedValue(null);
    const spawn = vi.fn(() => replacement.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      fetchRuntimeState,
      probeIntervalMs: 1_000,
      probeFailureThreshold: 1,
    });

    await supervisor.start();
    expect(supervisor.getState().runtimeOwnership).toBe('external');
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    expect(spawn).toHaveBeenCalledOnce();
    expect(supervisor.getActiveChild()).toBe(replacement.child);
  });

  it('defers launch while isWorkerAlive reports a draining worker even after probe closes', async () => {
    const replacement = createRun(850);
    const isWorkerAlive = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const spawn = vi.fn(() => replacement.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        release: vi.fn(),
      },
      fetchRuntimeState: vi.fn(async () => null),
      isWorkerAlive,
    });

    await supervisor.start();
    expect(spawn).not.toHaveBeenCalled();
    expect(supervisor.getState().phase).toBe('reconnecting');
    expect(supervisor.getState().message).toContain('Waiting for existing CLI worker');

    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();

    expect(spawn).toHaveBeenCalledOnce();
    expect(supervisor.getActiveChild()).toBe(replacement.child);
  });

  it('retries unreleased process tree on start() instead of spawning over survivors', async () => {
    const table = new FakeProcessTable();
    const first = spawnTableRun(table, { ignores: ['SIGTERM'], processGroup: true });
    const descendant = table.addDescendant(first.pid, { ignores: ['SIGTERM', 'SIGKILL'] });
    const replacement = spawnTableRun(table);
    const release = vi.fn();
    const spawn = vi
      .fn<() => LaunchHandle>()
      .mockReturnValueOnce(first.handle)
      .mockReturnValueOnce(replacement.handle);
    const supervisor = createSupervisor(async () => ({ spawn }), {
      terminationGraceMs: 1_000,
      forceKillWaitMs: 500,
      processOptions: { nodeProcess: table.api },
      ownership: {
        acquire: async () => ({ status: 'acquired' }),
        release,
      },
    });

    await supervisor.start();
    const stopPromise = supervisor.stop();
    const stopFailure = expect(stopPromise).rejects.toThrow('did not exit after SIGKILL');
    await vi.advanceTimersByTimeAsync(1_600);
    await stopFailure;
    expect(table.isAlive(first.pid)).toBe(false);
    expect(table.isAlive(descendant)).toBe(true);
    expect(release).not.toHaveBeenCalled();

    const blockedStart = supervisor.start();
    await vi.advanceTimersByTimeAsync(600);
    await blockedStart;
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(supervisor.getState().phase).toBe('fatal');
    expect(supervisor.getState().message).toContain('did not exit after SIGKILL');
    expect(release).not.toHaveBeenCalled();

    table.exitOnItsOwn(descendant);
    const recoveredStart = supervisor.start();
    await vi.advanceTimersByTimeAsync(600);
    await recoveredStart;
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(supervisor.getActiveChild()).toBe(replacement.child);
  });

  it('routes exit code 1 with unrelated "already running" stderr through decideExit and failure threshold', async () => {
    const runs = [createRun(870), createRun(871)];
    let index = 0;
    const decideExit = vi.fn(() => ({
      action: 'retry' as const,
      countFailure: true,
      message: 'auth lock conflict',
    }));
    const supervisor = createSupervisor(async () => ({ spawn: () => runs[index++]!.handle }), {
      decideExit,
      fatalFailureThreshold: 2,
      fatalFailureWindowMs: 60_000,
    });

    await supervisor.start();
    runs[0]!.exit({
      code: 1,
      stdout: '',
      stderr: 'Codex authentication is already running',
    });
    await flushMicrotasks();

    expect(decideExit).toHaveBeenCalledTimes(1);
    expect(supervisor.getState().phase).toBe('reconnecting');

    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    runs[1]!.exit({
      code: 1,
      stdout: '',
      stderr: 'Codex authentication is already running',
    });
    await flushMicrotasks();

    expect(decideExit).toHaveBeenCalledTimes(2);
    expect(supervisor.getState().phase).toBe('fatal');
  });

  it('tolerates a busy local worker for a few seconds but reports prolonged timeouts and explicit disconnection', async () => {
    const run = createRun(914);
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 914,
      updatedAtMs: 1,
      issues: [],
    };
    let mode: 'starting' | 'healthy' | 'timeout' | 'disconnected' = 'starting';
    const phases: string[] = [];
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      probeIntervalMs: 1_000,
      probeTimeoutMs: 800,
      fetchRuntimeState: async ({ timeoutMs, onTimeout }) => {
        if (mode === 'starting') return null;
        if (mode === 'disconnected') return { ...runtime, connectivity: 'reconnecting' };
        if (mode === 'healthy') return runtime;
        await new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
        onTimeout?.();
        return null;
      },
      onStateChange: ({ phase }) => phases.push(phase),
    });

    await supervisor.start();
    mode = 'healthy';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.getState().phase).toBe('running');

    mode = 'timeout';
    await vi.advanceTimersByTimeAsync(7_000);
    mode = 'healthy';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(phases).not.toContain('reconnecting');
    expect(supervisor.getState().runtime?.pid).toBe(runtime.pid);

    mode = 'timeout';
    await vi.advanceTimersByTimeAsync(7_900);
    expect(supervisor.getState().phase).toBe('running');
    expect(supervisor.getState().probeUnavailable).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.getState().phase).toBe('reconnecting');
    expect(supervisor.getState().probeUnavailable).toBe(true);
    expect(supervisor.getState().runtime?.pid).toBe(runtime.pid);

    mode = 'healthy';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.getState().phase).toBe('running');
    expect(supervisor.getState().probeUnavailable).toBeUndefined();
    mode = 'disconnected';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(supervisor.getState().phase).toBe('reconnecting');
    expect(supervisor.getState().probeUnavailable).toBeUndefined();
    expect(supervisor.getState().runtime?.pid).toBe(runtime.pid);

    mode = 'timeout';
    await vi.advanceTimersByTimeAsync(7_000);
    expect(supervisor.getState().probeUnavailable).toBeUndefined();
    expect(supervisor.getState().runtime?.pid).toBe(runtime.pid);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(supervisor.getState().probeUnavailable).toBe(true);
    expect(supervisor.getState().runtime?.pid).toBe(runtime.pid);

    const stop = supervisor.stop();
    run.exit({ code: 0, stdout: '', stderr: '' });
    await stop;
    expect(supervisor.getState().runtime).toBeUndefined();
  });

  it('retains attached external runtime identity on probe timeout while its lease holds, and clears when the lease disappears', async () => {
    const owner = { instanceId: 'daemon-1', pid: 820, mode: 'daemon' as const };
    const externalRuntime: CliRuntimeState = {
      schemaVersion: 1,
      phase: 'running',
      pid: 821,
      machineId: 'machine-ext-1',
      updatedAtMs: 1,
      issues: [],
      supervisor: { instanceId: owner.instanceId, pid: owner.pid, launchMode: owner.mode },
    };
    let leaseOwner: typeof owner | null = owner;
    let probeMode: 'ok' | 'timeout' | 'gone' = 'ok';
    const replacement = createRun(822);
    const spawn = vi.fn(() => replacement.handle);

    const supervisor = createSupervisor(async () => ({ spawn }), {
      existingRuntimePolicy: 'attach',
      ownership: {
        acquire: async () =>
          leaseOwner ? { status: 'occupied', owner: leaseOwner } : { status: 'acquired' },
        inspect: async () => leaseOwner,
        release: vi.fn(),
      },
      probeIntervalMs: 1_000,
      probeTimeoutMs: 800,
      probeFailureThreshold: 2,
      fetchRuntimeState: async ({ timeoutMs, onTimeout }) => {
        if (probeMode === 'ok') return externalRuntime;
        if (probeMode === 'gone') return null;
        await new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
        onTimeout?.();
        return null;
      },
    });

    await supervisor.start();
    expect(supervisor.getState().runtime?.machineId).toBe('machine-ext-1');
    expect(supervisor.getState().runtimeOwnership).toBe('external');

    probeMode = 'timeout';
    await vi.advanceTimersByTimeAsync(5_000);
    expect(supervisor.getState().phase).toBe('reconnecting');
    expect(supervisor.getState().probeUnavailable).toBe(true);
    expect(supervisor.getState().runtime?.machineId).toBe('machine-ext-1');
    expect(spawn).not.toHaveBeenCalled();

    leaseOwner = null;
    probeMode = 'gone';
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(spawn).toHaveBeenCalledOnce();
    expect(supervisor.getActiveChild()).toBe(replacement.child);

    const stop = supervisor.stop();
    replacement.exit({ code: 0, stdout: '', stderr: '' });
    await stop;
  });

  it('keeps startup grace across fast startup probes and falls back to probeIntervalMs after grace or runtime loss', async () => {
    const run = createRun(910);
    const runtime = {
      schemaVersion: 1 as const,
      phase: 'running' as const,
      pid: 910,
      updatedAtMs: 1,
      issues: [],
    };
    let available = false;
    let probeCalls = 0;
    const phases: string[] = [];
    const fetchRuntimeState = vi.fn(async () => {
      probeCalls += 1;
      return available ? runtime : null;
    });
    const supervisor = createSupervisor(async () => ({ spawn: () => run.handle }), {
      fetchRuntimeState,
      probeIntervalMs: 1_000,
      startupProbeIntervalMs: 75,
      probeFailureThreshold: 3,
      onStateChange: (state) => phases.push(state.phase),
    });

    await supervisor.start();
    await vi.advanceTimersByTimeAsync(600);
    expect(supervisor.getState().phase).toBe('starting');
    expect(phases).not.toContain('reconnecting');

    available = true;
    await vi.advanceTimersByTimeAsync(75);
    expect(supervisor.getState().phase).toBe('running');

    available = false;
    const callsAtHealthy = probeCalls;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(supervisor.getState().phase).toBe('reconnecting');
    expect(probeCalls - callsAtHealthy).toBeLessThanOrEqual(4);

    const callsAtUnavailable = probeCalls;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(probeCalls - callsAtUnavailable).toBe(1);
    const stopFirst = supervisor.stop();
    run.exit({ code: 0, stdout: '', stderr: '' });
    await stopFirst;

    const hungRun = createRun(911);
    let hungProbes = 0;
    const hungSupervisor = createSupervisor(async () => ({ spawn: () => hungRun.handle }), {
      fetchRuntimeState: vi.fn(async () => {
        hungProbes += 1;
        return null;
      }),
      probeIntervalMs: 1_000,
      startupProbeIntervalMs: 75,
      probeFailureThreshold: 3,
    });
    await hungSupervisor.start();
    await vi.advanceTimersByTimeAsync(2_925);
    expect(hungSupervisor.getState().phase).toBe('starting');

    await vi.advanceTimersByTimeAsync(75);
    expect(hungSupervisor.getState().phase).toBe('reconnecting');

    const probesAfterGrace = hungProbes;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hungProbes - probesAfterGrace).toBe(1);
    const stopHung = hungSupervisor.stop();
    hungRun.exit({ code: 0, stdout: '', stderr: '' });
    await stopHung;
  });
});
