import assert from 'node:assert/strict'
import test from 'node:test'
import { Cause, Effect, Layer } from 'effect'
import { makeApplicationRuntime } from '@lody/shared/node/application-runtime'
import {
  LoginShellCacheLive,
  LoginShellEnvironment,
  recoverLoginShellCacheShutdown
} from '@lody/shared/node/login-shell-env'
import { CommandTimedOut, ProcessReleaseFailed, TerminationFailed } from '@lody/shared/node/process'
import { bindUserShellEnvCacheLegacy, getUserShellEnvCachedLegacy } from './shell-env.ts'

const bind = (probe, recover = Effect.failCause) => {
  const owner = makeApplicationRuntime(
    LoginShellCacheLive.pipe(
      Layer.provide(
        Layer.succeed(LoginShellEnvironment, {
          probe: () => probe
        })
      )
    ),
    { recover, project: Cause.squash }
  )
  bindUserShellEnvCacheLegacy(owner)
  return owner
}

void test(
  'clean probe timeout degrades to null so Electron launchers fall back to process.env',
  { skip: process.platform === 'win32' },
  async () => {
    const prevDisable = process.env.LODY_ELECTRON_DISABLE_SHELL_ENV
    delete process.env.LODY_ELECTRON_DISABLE_SHELL_ENV
    const owner = bind(
      Effect.fail(
        new CommandTimedOut({
          command: '/usr/bin/zsh',
          message: '/usr/bin/zsh -ilc ... did not finish within 15s'
        })
      )
    )
    try {
      assert.equal(await getUserShellEnvCachedLegacy(), null)
    } finally {
      await owner.closeLegacy()
      if (prevDisable === undefined) delete process.env.LODY_ELECTRON_DISABLE_SHELL_ENV
      else process.env.LODY_ELECTRON_DISABLE_SHELL_ENV = prevDisable
    }
  }
)

void test(
  'probe timeout paired with unconfirmed process release still fails Electron launchers',
  { skip: process.platform === 'win32' },
  async () => {
    const prevDisable = process.env.LODY_ELECTRON_DISABLE_SHELL_ENV
    delete process.env.LODY_ELECTRON_DISABLE_SHELL_ENV
    let alive = true
    const resource = {
      tree: {
        description: 'process group 4242',
        isAlive: Effect.sync(() => alive)
      },
      terminate: () =>
        Effect.suspend(() =>
          alive
            ? Effect.fail(
                new TerminationFailed({
                  target: 'process group 4242',
                  message: 'process still alive'
                })
              )
            : Effect.void
        )
    }
    const releaseError = new ProcessReleaseFailed(
      resource,
      { graceMs: 0, killWaitMs: 1_000 },
      new TerminationFailed({ target: 'process group 4242', message: 'process still alive' })
    )
    const owner = bind(
      Effect.failCause(
        Cause.combine(
          Cause.fail(new CommandTimedOut({ command: '/usr/bin/zsh', message: 'timed out' })),
          Cause.die(releaseError)
        )
      ),
      recoverLoginShellCacheShutdown
    )
    try {
      await assert.rejects(() => getUserShellEnvCachedLegacy())
      await assert.rejects(() => owner.closeLegacy(), { _tag: 'LoginShellCacheShutdownFailed' })
      alive = false
      await owner.closeLegacy()
    } finally {
      if (prevDisable === undefined) delete process.env.LODY_ELECTRON_DISABLE_SHELL_ENV
      else process.env.LODY_ELECTRON_DISABLE_SHELL_ENV = prevDisable
    }
  }
)
