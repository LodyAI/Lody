import assert from 'node:assert/strict'
import test from 'node:test'
import {
  resolveMainWindowRuntimePolicy,
  resolveProcessMainWindowRuntimePolicy
} from './window-runtime-policy.ts'

void test('unpackaged E2E runs stay hidden and suppress app activation by default', () => {
  assert.deepEqual(
    resolveMainWindowRuntimePolicy({
      isPackaged: false,
      e2eFlag: '1'
    }),
    {
      backgroundThrottling: false,
      showWhenReady: false,
      suppressAppActivation: true
    }
  )
})

void test('LODY_E2E_SHOW_WINDOW=1 opts unpackaged E2E back into visible window presentation while keeping background throttling disabled', () => {
  assert.deepEqual(
    resolveProcessMainWindowRuntimePolicy(false, {
      LODY_E2E: '1',
      LODY_E2E_SHOW_WINDOW: '1'
    }),
    {
      backgroundThrottling: false,
      showWhenReady: true,
      suppressAppActivation: false
    }
  )
})

void test('packaged and normal dev launches never suppress window presentation or app activation', () => {
  assert.deepEqual(
    resolveMainWindowRuntimePolicy({
      isPackaged: true,
      e2eFlag: '1'
    }),
    {
      backgroundThrottling: true,
      showWhenReady: true,
      suppressAppActivation: false
    }
  )

  assert.deepEqual(
    resolveMainWindowRuntimePolicy({
      isPackaged: false
    }),
    {
      backgroundThrottling: true,
      showWhenReady: true,
      suppressAppActivation: false
    }
  )
})
