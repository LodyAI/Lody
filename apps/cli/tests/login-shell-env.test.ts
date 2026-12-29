import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cause, Effect, Layer } from 'effect';
import { makeApplicationRuntime } from '@lody/shared/node/application-runtime';
import {
  LoginShellCacheLive,
  LoginShellEnvironment,
  recoverLoginShellCacheShutdown,
} from '@lody/shared/node/login-shell-env';
import {
  CommandTimedOut,
  ProcessReleaseFailed,
  TerminationFailed,
  type ManagedProcess,
} from '@lody/shared/node/process';
import {
  bindLoginShellCacheLegacy,
  closeLoginShellApplicationLegacy,
  getCachedLoginShellEnvSyncLegacy,
  getLoginShellEnvLegacy,
} from '../src/agent/login-shell-env';

const bind = (
  probe: Effect.Effect<NodeJS.ProcessEnv | null, CommandTimedOut>,
  recover: (cause: Cause.Cause<unknown>) => Effect.Effect<void, unknown> = Effect.failCause
) => {
  const owner = makeApplicationRuntime(
    LoginShellCacheLive.pipe(
      Layer.provide(
        Layer.succeed(LoginShellEnvironment, {
          probe: () => probe,
        })
      )
    ),
    { recover, project: Cause.squash }
  );
  bindLoginShellCacheLegacy(owner);
  return owner;
};

describe('application-owned login shell launcher boundary', () => {
  beforeEach(() => {
    delete process.env.LODY_DISABLE_SHELL_ENV;
  });
  afterEach(async () => {
    await closeLoginShellApplicationLegacy();
    delete process.env.LODY_DISABLE_SHELL_ENV;
    vi.useRealTimers();
  });

  it('disabled probing yields an empty overlay without requiring an owner', async () => {
    process.env.LODY_DISABLE_SHELL_ENV = '1';
    expect(getCachedLoginShellEnvSyncLegacy()).toEqual({});
    await expect(getLoginShellEnvLegacy()).resolves.toEqual({});
  });

  it('a cold synchronous read starts the owned probe and both readers receive its late result', async () => {
    vi.useFakeTimers();
    const result = Promise.withResolvers<NodeJS.ProcessEnv>();
    bind(Effect.promise(() => result.promise));
    expect(getCachedLoginShellEnvSyncLegacy()).toEqual({});
    const first = getLoginShellEnvLegacy();
    await vi.advanceTimersByTimeAsync(3000);
    await expect(first).resolves.toEqual({});
    const env = { PATH: '/profile/bin' };
    result.resolve(env);
    await vi.advanceTimersByTimeAsync(0);
    expect(getCachedLoginShellEnvSyncLegacy()).toBe(env);
    await expect(getLoginShellEnvLegacy()).resolves.toBe(env);
  });

  it('an early failed probe remains visible to synchronous and asynchronous launchers', async () => {
    const failure = new Error('shell cleanup failed');
    bind(Effect.die(failure));
    await expect(getLoginShellEnvLegacy()).rejects.toBe(failure);
    expect(() => getCachedLoginShellEnvSyncLegacy()).toThrow(failure);
    await expect(getLoginShellEnvLegacy()).rejects.toBe(failure);
  });

  it('a late failure replaces the pending empty overlay and a closed generation cannot supply a new one', async () => {
    vi.useFakeTimers();
    const result = Promise.withResolvers<NodeJS.ProcessEnv>();
    const owner = bind(Effect.promise(() => result.promise));
    const early = getLoginShellEnvLegacy();
    await vi.advanceTimersByTimeAsync(3000);
    await expect(early).resolves.toEqual({});
    const failure = new Error('unreleased shell');
    result.reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    expect(() => getCachedLoginShellEnvSyncLegacy()).toThrow(failure);
    await expect(getLoginShellEnvLegacy()).rejects.toBe(failure);
    await owner.closeLegacy();
    bind(Effect.succeed({ PATH: '/next-generation/bin' }));
    const next = getLoginShellEnvLegacy();
    await vi.advanceTimersByTimeAsync(0);
    await expect(next).resolves.toEqual({ PATH: '/next-generation/bin' });
  });

  it('a clean probe timeout degrades to an empty overlay instead of blocking async or sync launchers', async () => {
    bind(
      Effect.fail(
        new CommandTimedOut({
          command: '/usr/bin/zsh',
          message: '/usr/bin/zsh -ilc ... did not finish within 15s',
        })
      )
    );
    await expect(getLoginShellEnvLegacy()).resolves.toEqual({});
    expect(getCachedLoginShellEnvSyncLegacy()).toEqual({});
  });

  it('a probe timeout paired with unconfirmed process release still fails launchers', async () => {
    let alive = true;
    const resource = {
      tree: {
        description: 'process group 4242',
        isAlive: Effect.sync(() => alive),
      },
      terminate: () =>
        Effect.suspend(() =>
          alive
            ? Effect.fail(
                new TerminationFailed({
                  target: 'process group 4242',
                  message: 'process still alive',
                })
              )
            : Effect.void
        ),
    } as unknown as ManagedProcess;
    const releaseError = new ProcessReleaseFailed(
      resource,
      { graceMs: 0, killWaitMs: 1_000 },
      new TerminationFailed({ target: 'process group 4242', message: 'process still alive' })
    );
    const owner = bind(
      Effect.failCause(
        Cause.combine(
          Cause.fail(new CommandTimedOut({ command: '/usr/bin/zsh', message: 'timed out' })),
          Cause.die(releaseError)
        )
      ),
      recoverLoginShellCacheShutdown
    );
    await expect(getLoginShellEnvLegacy()).rejects.toThrow();
    expect(() => getCachedLoginShellEnvSyncLegacy()).toThrow();
    await expect(owner.closeLegacy()).rejects.toMatchObject({
      _tag: 'LoginShellCacheShutdownFailed',
    });
    alive = false;
    await expect(owner.closeLegacy()).resolves.toBeUndefined();
  });

  it('application close waits for pending producer cleanup and rejects new launchers', async () => {
    const started = Promise.withResolvers<void>();
    const cleaning = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let held = false;
    bind(
      Effect.acquireUseRelease(
        Effect.sync(() => {
          held = true;
        }),
        () => Effect.sync(() => started.resolve()).pipe(Effect.andThen(Effect.never)),
        () =>
          Effect.sync(() => cleaning.resolve()).pipe(
            Effect.andThen(Effect.promise(() => release.promise)),
            Effect.andThen(
              Effect.sync(() => {
                held = false;
              })
            )
          )
      )
    );
    getCachedLoginShellEnvSyncLegacy();
    await started.promise;
    const closing = closeLoginShellApplicationLegacy();
    await cleaning.promise;
    expect(held).toBe(true);
    expect(() => bind(Effect.succeed({ PATH: '/unsafe-replacement' }))).toThrow('already bound');
    await expect(getLoginShellEnvLegacy()).rejects.toMatchObject({ _tag: 'LoginShellCacheClosed' });
    release.resolve();
    await closing;
    expect(held).toBe(false);
  });
});
