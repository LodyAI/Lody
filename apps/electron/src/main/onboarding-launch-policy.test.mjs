import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveInitialDesktopPath } from './onboarding-launch-policy.ts'

void test('packaged builds ignore initialPath and follow onboardingCompleted', () => {
  assert.equal(
    resolveInitialDesktopPath({
      isPackaged: true,
      onboardingCompleted: false,
      forceOnboarding: false,
      initialPath: '/local/today'
    }),
    '/onboarding'
  )
  assert.equal(
    resolveInitialDesktopPath({
      isPackaged: true,
      onboardingCompleted: true,
      forceOnboarding: false,
      initialPath: '/local/today'
    }),
    '/'
  )
})

void test('forceOnboarding always routes to /onboarding', () => {
  assert.equal(
    resolveInitialDesktopPath({
      isPackaged: false,
      onboardingCompleted: true,
      forceOnboarding: true,
      initialPath: '/local/sessions/abc'
    }),
    '/onboarding'
  )
})

void test('unpackaged builds accept valid internal paths and reject origin escapes', () => {
  assert.equal(
    resolveInitialDesktopPath({
      isPackaged: false,
      onboardingCompleted: false,
      forceOnboarding: false,
      initialPath: '/local/sessions/abc?tab=diff#top'
    }),
    '/local/sessions/abc?tab=diff#top'
  )

  for (const unsafe of [
    '//example.invalid/path',
    '/\\example.invalid',
    '/\\example.invalid/foo',
    'https://example.invalid/local',
    'relative/path',
    '   '
  ]) {
    assert.equal(
      resolveInitialDesktopPath({
        isPackaged: false,
        onboardingCompleted: false,
        forceOnboarding: false,
        initialPath: unsafe
      }),
      '/',
      `Expected unsafe initialPath ${JSON.stringify(unsafe)} to fall back to '/'`
    )
  }
})
