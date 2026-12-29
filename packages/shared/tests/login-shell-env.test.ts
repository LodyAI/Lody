import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach } from 'vitest';
import { describe, expect, it } from '@effect/vitest';
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Option } from 'effect';
import { TestClock } from 'effect/testing';

import {
  LoginShellCache,
  LoginShellCacheLive,
  LoginShellEnvironment,
  loginShellEnvLayer,
  probeLoginShellEnv,
} from '../src/node/login-shell-env';
import { CommandTimedOut, ProcessReleaseFailed, SpawnFailed } from '../src/node/process';

import { FakeProcessTable } from '../src/node/process-testing';

const runProbe = (options: Parameters<typeof probeLoginShellEnv>[0]) =>
  Effect.runPromise(probeLoginShellEnv(options).pipe(Effect.provide(loginShellEnvLayer())));

// Real shells under a throwaway HOME: the probe's contract is what a login
// shell's rc files leave in its environment.
describe.skipIf(process.platform === 'win32')('login-shell probe profiles', () => {
  let home: string;
  const env = () => ({ HOME: home, PATH: '/usr/bin:/bin', ZDOTDIR: home });

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'lody-login-shell-'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it('recovers what the login profile exports, whatever the profile prints', async () => {
    await writeFile(
      path.join(home, '.profile'),
      'echo "welcome banner"\nexport LODY_PROBE_VALUE="$(printf \'one\\ntwo=three\')"\n'
    );

    const result = await runProbe({
      shell: '/bin/sh',
      env: env(),
      timeout: '10 seconds',
    });

    expect(result?.LODY_PROBE_VALUE).toBe('one\ntwo=three');
    expect(result?.HOME).toBe(home);
    // Every variable keeps its name, including the first one after the
    // delimiter (macOS /bin/sh prints `echo -n` literally).
    expect(result?.PATH).toBeDefined();
    expect(Object.keys(result ?? {}).filter((key) => /\s/u.test(key))).toEqual([]);
  });

  // The probe disables oh-my-zsh auto-update and tmux autostart for itself;
  // passing them on would disable them in every Lody terminal too.
  it('returns none of the variables the probe injected into its own shell', async () => {
    const result = await runProbe({
      shell: '/bin/sh',
      env: { ...env(), ZSH_TMUX_AUTOSTART: 'true' },
      timeout: '10 seconds',
    });

    expect(result?.DISABLE_AUTO_UPDATE).toBeUndefined();
    expect(result?.ZSH_TMUX_AUTOSTARTED).toBeUndefined();
    expect(result?.ZSH_TMUX_AUTOSTART).toBe('true');
    expect(result?.ZSH_DISABLE_COMPFIX).toBeUndefined();
    expect(result?.POWERLEVEL9K_INSTANT_PROMPT).toBeUndefined();
    expect(result?.LODY_SHELL_ENV_PROBE).toBeUndefined();
  });

  it('completes without timing out when an rc background job inherits stdio', async () => {
    await writeFile(
      path.join(home, '.profile'),
      'export LODY_PROBE_VALUE=with-bg-job\n(sleep 30 &)\n'
    );

    const result = await runProbe({
      shell: '/bin/sh',
      env: env(),
      timeout: '5 seconds',
    });

    expect(result?.LODY_PROBE_VALUE).toBe('with-bg-job');
  });

  it.skipIf(!existsSync('/bin/zsh') && !existsSync('/bin/bash'))(
    'falls back to zsh or bash when the login shell cannot start',
    async () => {
      const exportLine = 'export LODY_PROBE_VALUE=fallback\n';
      await writeFile(path.join(home, '.zshenv'), exportLine);
      await writeFile(path.join(home, '.bash_profile'), exportLine);

      const result = await runProbe({
        shell: '/nonexistent/lody-shell',
        env: env(),
        timeout: '10 seconds',
      });

      expect(result?.LODY_PROBE_VALUE).toBe('fallback');
    }
  );
});

describe('native login-shell probe ownership', () => {
  it.effect(
    'falls back from a hung interactive shell (-ilc) to non-interactive login (-lc) within the same budget',
    () => {
      const table = new FakeProcessTable();
      table.queueSpawn({ ignores: ['SIGTERM'] });
      return Effect.gen(function* () {
        const interactiveReady = yield* Deferred.make<void>();
        const spawnedArgs: Array<readonly string[]> = [];
        let interactivePid = -1;
        let interactiveDescendant = -1;
        const layer = loginShellEnvLayer({
          nodeProcess: {
            ...table.api,
            spawn: (command, args, options) => {
              spawnedArgs.push([...args]);
              const child = table.api.spawn(command, args, options);
              if (args[0] === '-ilc') {
                interactivePid = child.pid!;
                interactiveDescendant = table.addDescendant(child.pid!, { ignores: ['SIGTERM'] });
                Deferred.doneUnsafe(interactiveReady, Effect.void);
              } else if (args[0] === '-lc' && child.pid !== undefined) {
                table
                  .childOf(child.pid)!
                  .stdout.write(
                    '_LODY_SHELL_ENV_DELIMITER_PATH=/opt/homebrew/bin:/usr/bin\0LODY_LOGIN=from-lc\0_LODY_SHELL_ENV_DELIMITER_'
                  );
                queueMicrotask(() => table.exitOnItsOwn(child.pid!));
              }
              return child;
            },
          },
        });
        const fiber = yield* Effect.forkChild(
          probeLoginShellEnv({ shell: '/bin/zsh', env: {}, timeout: 15_000 }).pipe(
            Effect.provide(layer)
          )
        );
        yield* Deferred.await(interactiveReady);
        yield* TestClock.adjust(7_999);
        expect(table.isAlive(interactivePid)).toBe(true);
        expect(table.isAlive(interactiveDescendant)).toBe(true);
        yield* TestClock.adjust(1);
        const result = yield* Fiber.join(fiber);
        expect(result).toEqual({
          PATH: '/opt/homebrew/bin:/usr/bin',
          LODY_LOGIN: 'from-lc',
        });
        expect(spawnedArgs.map((args) => args[0])).toEqual(['-ilc', '-lc']);
        expect(table.isAlive(interactivePid)).toBe(false);
        expect(table.isAlive(interactiveDescendant)).toBe(false);
      });
    }
  );

  it.effect(
    'times out the whole shell tree across interactive and login fallback and reports failure instead of an absent environment',
    () => {
      const table = new FakeProcessTable();
      table.queueSpawn({ ignores: ['SIGTERM'] });
      table.queueSpawn({ ignores: ['SIGTERM'] });
      return Effect.gen(function* () {
        const interactiveReady = yield* Deferred.make<void>();
        const fallbackReady = yield* Deferred.make<void>();
        let interactivePid = -1;
        let interactiveDescendant = -1;
        let fallbackPid = -1;
        let fallbackDescendant = -1;
        const layer = loginShellEnvLayer({
          nodeProcess: {
            ...table.api,
            spawn: (command, args, options) => {
              const child = table.api.spawn(command, args, options);
              if (args[0] === '-ilc') {
                interactivePid = child.pid!;
                interactiveDescendant = table.addDescendant(child.pid!, { ignores: ['SIGTERM'] });
                Deferred.doneUnsafe(interactiveReady, Effect.void);
              } else if (args[0] === '-lc') {
                fallbackPid = child.pid!;
                fallbackDescendant = table.addDescendant(child.pid!, { ignores: ['SIGTERM'] });
                Deferred.doneUnsafe(fallbackReady, Effect.void);
              }
              return child;
            },
          },
        });
        const fiber = yield* Effect.forkChild(
          probeLoginShellEnv({ shell: '/bin/sh', env: {}, timeout: 1000 }).pipe(
            Effect.provide(layer)
          )
        );
        yield* Deferred.await(interactiveReady);
        yield* TestClock.adjust(665);
        expect(table.isAlive(interactivePid)).toBe(true);
        expect(table.isAlive(interactiveDescendant)).toBe(true);
        yield* TestClock.adjust(1);
        yield* Deferred.await(fallbackReady);
        expect(table.isAlive(interactivePid)).toBe(false);
        expect(table.isAlive(interactiveDescendant)).toBe(false);
        yield* TestClock.adjust(333);
        expect(table.isAlive(fallbackPid)).toBe(true);
        expect(table.isAlive(fallbackDescendant)).toBe(true);
        yield* TestClock.adjust(1);
        const exit = yield* Fiber.await(fiber);
        if (!Exit.isFailure(exit)) throw new Error('Expected probe timeout');
        expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
          CommandTimedOut
        );
        expect(table.isAlive(fallbackPid)).toBe(false);
        expect(table.isAlive(fallbackDescendant)).toBe(false);
      });
    }
  );

  it.effect(
    'never spawns a non-interactive fallback when interactive cleanup leaves an unconfirmed process owner',
    () => {
      const table = new FakeProcessTable();
      table.queueSpawn({ ignores: ['SIGTERM', 'SIGKILL'] });
      return Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const spawnedArgs: Array<readonly string[]> = [];
        const layer = loginShellEnvLayer({
          nodeProcess: {
            ...table.api,
            spawn: (command, args, options) => {
              spawnedArgs.push([...args]);
              const child = table.api.spawn(command, args, options);
              Deferred.doneUnsafe(ready, Effect.void);
              return child;
            },
          },
        });
        const fiber = yield* Effect.forkChild(
          probeLoginShellEnv({ shell: '/bin/zsh', env: {}, timeout: 1000 }).pipe(
            Effect.provide(layer)
          )
        );
        yield* Deferred.await(ready);
        yield* TestClock.adjust(666);
        yield* TestClock.adjust(1_000);
        const exit = yield* Fiber.await(fiber);
        if (!Exit.isFailure(exit)) throw new Error('Expected release failure');
        expect(spawnedArgs.map((args) => args[0])).toEqual(['-ilc']);
        expect(
          exit.cause.reasons.some(
            (reason) => Cause.isDieReason(reason) && reason.defect instanceof ProcessReleaseFailed
          )
        ).toBe(true);
      });
    }
  );

  it.effect(
    'backs off consecutive clean timeouts in the shared cache after the initial 5s retry',
    () =>
      Effect.gen(function* () {
        let attempts = 0;
        const envLayer = LoginShellCacheLive.pipe(
          Layer.provide(
            Layer.succeed(LoginShellEnvironment, {
              probe: () =>
                Effect.suspend(() => {
                  attempts += 1;
                  return Effect.fail(
                    new CommandTimedOut({ command: '/bin/zsh', message: 'timed out' })
                  );
                }),
            })
          )
        );
        yield* Effect.gen(function* () {
          const cache = yield* LoginShellCache;
          expect(Exit.isFailure(yield* Effect.exit(cache.get()))).toBe(true);
          expect(attempts).toBe(1);
          yield* TestClock.adjust(5_000);
          expect(Exit.isFailure(yield* Effect.exit(cache.get()))).toBe(true);
          expect(attempts).toBe(2);
          yield* TestClock.adjust(5_000);
          expect(Exit.isFailure(yield* Effect.exit(cache.get()))).toBe(true);
          expect(attempts).toBe(2);
          yield* TestClock.adjust(25_000);
          expect(Exit.isFailure(yield* Effect.exit(cache.get()))).toBe(true);
          expect(attempts).toBe(3);
        }).pipe(Effect.provide(envLayer));
      })
  );

  it.effect(
    'an inaccessible shell remains a startup failure rather than trying a different identity',
    () => {
      const table = new FakeProcessTable();
      table.queueSpawn({
        failWith: Object.assign(new Error('permission denied'), { code: 'EACCES' }),
      });
      return Effect.gen(function* () {
        const exit = yield* Effect.exit(probeLoginShellEnv({ shell: '/private/shell', env: {} }));
        if (!Exit.isFailure(exit)) throw new Error('Expected startup failure');
        const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
        expect(error).toBeInstanceOf(SpawnFailed);
        expect((error as SpawnFailed).cause).toMatchObject({ code: 'EACCES' });
      }).pipe(
        Effect.provide(
          loginShellEnvLayer({
            nodeProcess: {
              ...table.api,
              spawn: (command, args, options) => {
                const child = table.api.spawn(command, args, options);
                if (child.pid !== undefined) {
                  table
                    .childOf(child.pid)!
                    .stdout.write(
                      '_LODY_SHELL_ENV_DELIMITER_PATH=/wrong-fallback\0_LODY_SHELL_ENV_DELIMITER_'
                    );
                  queueMicrotask(() => table.exitOnItsOwn(child.pid!));
                }
                return child;
              },
            },
          })
        )
      );
    }
  );
});
