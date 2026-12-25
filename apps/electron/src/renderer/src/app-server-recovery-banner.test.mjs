import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import {
  RECOVERY_BANNER_KEYS,
  createInitialRecoveryBannerState,
  reconcileRecoveryBannerState,
  recoveryBannerDescriptionKey,
  recoveryBannerErrorKey,
  runAppServerRecoveryRestart,
  runAppServerRecoveryRetry
} from './app-server-recovery-banner-core.ts'

const LOCALES = ['en', 'zh_CN', 'zh_Hant', 'ja', 'ko', 'es', 'fr', 'ru']

function readLocale(language) {
  return JSON.parse(
    readFileSync(new URL(`../../../../../locales/${language}.json`, import.meta.url), 'utf8')
  )
}

void test('reconcileRecoveryBannerState tracks recovery events and auto-clears when null arrives', () => {
  const initial = createInitialRecoveryBannerState()
  assert.equal(initial.recovery, null)
  assert.equal(initial.action, 'idle')
  assert.equal(initial.error, null)

  const crashLoop = {
    reason: 'abnormal-exit',
    fatal: false,
    crashCount: 3,
    detail: 'exitCode=1'
  }
  const active = reconcileRecoveryBannerState(initial, crashLoop)
  assert.deepEqual(active.recovery, crashLoop)
  assert.equal(recoveryBannerDescriptionKey(crashLoop), RECOVERY_BANNER_KEYS.descriptionCrashLoop)

  const retryingWithError = { ...active, action: 'retrying', error: 'retry_failed' }
  const fatal = {
    reason: 'launch-failed',
    fatal: true,
    crashCount: 1,
    detail: 'exitCode=127'
  }
  const updated = reconcileRecoveryBannerState(retryingWithError, fatal)
  assert.deepEqual(updated.recovery, fatal)
  assert.equal(updated.action, 'idle')
  assert.equal(recoveryBannerDescriptionKey(fatal), RECOVERY_BANNER_KEYS.descriptionFatal)

  const cleared = reconcileRecoveryBannerState(updated, null)
  assert.deepEqual(cleared, createInitialRecoveryBannerState())
})

void test('runAppServerRecoveryRetry and runAppServerRecoveryRestart map IPC outcomes cleanly', async () => {
  const retryOk = await runAppServerRecoveryRetry({
    app: {
      getAppServerBridgeStatus: async () => ({ recovery: null }),
      retryAppServerBridgeRecovery: async () => ({ ok: true }),
      relaunchForAppServerCutover: async () => 'quitting'
    }
  })
  assert.deepEqual(retryOk, { ok: true })

  const retryFalse = await runAppServerRecoveryRetry({
    app: {
      getAppServerBridgeStatus: async () => ({ recovery: null }),
      retryAppServerBridgeRecovery: async () => ({ ok: false, error: 'still_broken' }),
      relaunchForAppServerCutover: async () => 'quitting'
    }
  })
  assert.deepEqual(retryFalse, { ok: false, error: 'retry_failed' })

  const retryThrow = await runAppServerRecoveryRetry({
    app: {
      getAppServerBridgeStatus: async () => ({ recovery: null }),
      retryAppServerBridgeRecovery: async () => {
        throw new Error('ipc_error')
      },
      relaunchForAppServerCutover: async () => 'quitting'
    }
  })
  assert.deepEqual(retryThrow, { ok: false, error: 'retry_failed' })

  const restartQuitting = await runAppServerRecoveryRestart({
    app: {
      getAppServerBridgeStatus: async () => ({ recovery: null }),
      retryAppServerBridgeRecovery: async () => ({ ok: true }),
      relaunchForAppServerCutover: async () => 'quitting'
    }
  })
  assert.deepEqual(restartQuitting, { ok: true })

  const restartCancelled = await runAppServerRecoveryRestart({
    app: {
      getAppServerBridgeStatus: async () => ({ recovery: null }),
      retryAppServerBridgeRecovery: async () => ({ ok: true }),
      relaunchForAppServerCutover: async () => 'cancelled'
    }
  })
  assert.deepEqual(restartCancelled, { ok: false, error: 'relaunch_cancelled' })

  const restartFailed = await runAppServerRecoveryRestart({
    app: {
      getAppServerBridgeStatus: async () => ({ recovery: null }),
      retryAppServerBridgeRecovery: async () => ({ ok: true }),
      relaunchForAppServerCutover: async () => {
        throw new Error('quit_failed')
      }
    }
  })
  assert.deepEqual(restartFailed, { ok: false, error: 'relaunch_failed' })

  assert.equal(recoveryBannerErrorKey('retry_failed'), RECOVERY_BANNER_KEYS.errorRetryFailed)
  assert.equal(
    recoveryBannerErrorKey('relaunch_cancelled'),
    RECOVERY_BANNER_KEYS.errorRelaunchCancelled
  )
  assert.equal(recoveryBannerErrorKey('relaunch_failed'), RECOVERY_BANNER_KEYS.errorRelaunchFailed)
})

void test('recovery banner copy is translated in every product language', () => {
  const keys = Object.values(RECOVERY_BANNER_KEYS)
  const english = readLocale('en')
  for (const language of LOCALES) {
    const resources = readLocale(language)
    for (const key of keys) {
      assert.equal(typeof resources[key], 'string', `${language} lacks ${key}`)
      assert.notEqual(resources[key].trim(), '', `${language} ${key} is empty`)
      if (language !== 'en') {
        assert.notEqual(resources[key], english[key], `${language} ${key} is untranslated`)
      }
    }
  }
  assert.notEqual(
    readLocale('zh_Hant')[RECOVERY_BANNER_KEYS.title],
    readLocale('zh_CN')[RECOVERY_BANNER_KEYS.title]
  )
})
