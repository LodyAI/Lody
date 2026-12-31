import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildAccountEntitlementRequest,
  buildAccountProfileRequest,
  buildAccountUsageRequest,
  classifyAccountError,
  CLOUD_ACCOUNT_MAX_MODELS,
  fetchAccountEntitlement,
  fetchAccountProfile,
  fetchAccountUsage,
  isAccountRevocationError,
  parseAccountEntitlement,
  parseAccountProfile,
  parseAccountUsage
} from './cloud-account-api.ts'

test('K6 account request builders emit exact minimal payloads and reject local or invalid targets', () => {
  assert.deepEqual(buildAccountProfileRequest(), { op: 'accountProfile' })
  assert.deepEqual(buildAccountEntitlementRequest('ws_cloud'), {
    op: 'accountEntitlement',
    workspaceId: 'ws_cloud'
  })
  assert.deepEqual(buildAccountUsageRequest('ws_cloud'), {
    op: 'accountUsage',
    workspaceId: 'ws_cloud',
    range: 'month'
  })
  assert.deepEqual(buildAccountUsageRequest('ws_cloud', 'week'), {
    op: 'accountUsage',
    workspaceId: 'ws_cloud',
    range: 'week'
  })

  for (const badWs of [
    '',
    ' ws ',
    'local',
    'lw_local',
    'local:default',
    'ws/other',
    'ws\n1',
    'a'.repeat(129)
  ]) {
    assert.throws(() => buildAccountEntitlementRequest(badWs), /invalidRequest/)
    assert.throws(() => buildAccountUsageRequest(badWs, 'day'), /invalidRequest/)
  }
  assert.throws(() => buildAccountUsageRequest('ws_cloud', 'year'), /invalidRequest/)
})

test('parseAccountProfile strips secrets/extra fields and drops unmasked emails', () => {
  const profile = parseAccountProfile({
    op: 'accountProfile',
    userId: 'u-1',
    name: 'Alice\nBuilder',
    email: 'a***@example.com',
    emailVerified: true,
    token: 'must-drop',
    image: 'https://cdn.example/avatar.png',
    session: { id: 'must-drop' }
  })
  assert.deepEqual(profile, {
    op: 'accountProfile',
    name: 'Alice Builder',
    email: 'a***@example.com',
    emailVerified: true
  })

  const unmasked = parseAccountProfile({
    op: 'accountProfile',
    userId: 'u-1',
    name: 'alice@example.com',
    email: 'alice@example.com',
    emailVerified: false
  })
  assert.deepEqual(unmasked, {
    op: 'accountProfile',
    emailVerified: false
  })
  assert.equal(parseAccountProfile({ op: 'other', userId: 'u-1', emailVerified: true }), null)
  assert.equal(parseAccountProfile({ op: 'accountProfile', emailVerified: 'yes' }), null)
  assert.equal(
    parseAccountProfile({
      op: 'accountProfile',
      email: 'alice***@example.com',
      emailVerified: true
    })?.email,
    undefined
  )
})

test('parseAccountEntitlement validates enums, workspace match, and strips billing write fields', () => {
  const parsed = parseAccountEntitlement(
    {
      op: 'accountEntitlement',
      workspaceId: 'ws_cloud',
      planTier: 'plus',
      effectivePlanTier: 'enterprise',
      entitlementSource: 'stripe_gift',
      checkoutPending: false,
      promotionalEntitlementEndsAt: 1735600000000,
      portalUrl: 'https://billing.example/drop'
    },
    'ws_cloud'
  )
  assert.deepEqual(parsed, {
    op: 'accountEntitlement',
    workspaceId: 'ws_cloud',
    planTier: 'plus',
    effectivePlanTier: 'enterprise',
    entitlementSource: 'stripe_gift',
    checkoutPending: false,
    promotionalEntitlementEndsAt: 1735600000000
  })

  assert.equal(parseAccountEntitlement(parsed, 'ws_other'), null)
  assert.equal(parseAccountEntitlement({ ...parsed, planTier: 'gold' }, 'ws_cloud'), null)
  assert.equal(
    parseAccountEntitlement({ ...parsed, promotionalEntitlementEndsAt: -5 }, 'ws_cloud'),
    null
  )
})

test('parseAccountUsage enforces bounds, drops other members, and handles optional mine bucket', () => {
  const models = Array.from({ length: CLOUD_ACCOUNT_MAX_MODELS + 5 }, (_, i) => ({
    modelId: `model-${i}`,
    tokens: i + 1,
    costUsd: 0.01 * i
  }))
  const parsed = parseAccountUsage(
    {
      op: 'accountUsage',
      workspaceId: 'ws_cloud',
      range: 'day',
      totals: { tokens: 100, costUsd: 1.5, models },
      mine: { tokens: 40, costUsd: 0.5, models: [{ modelId: 'gpt-5', tokens: 40, costUsd: 0.5 }] },
      byUser: [{ userId: 'other', tokens: 60 }]
    },
    'ws_cloud',
    'day'
  )
  assert.equal(parsed?.totals.models.length, CLOUD_ACCOUNT_MAX_MODELS)
  assert.equal('byUser' in parsed, false)
  assert.deepEqual(parsed?.mine, {
    tokens: 40,
    costUsd: 0.5,
    models: [{ modelId: 'gpt-5', tokens: 40, costUsd: 0.5 }]
  })

  assert.equal(parseAccountUsage(parsed, 'ws_other', 'day'), null)
  assert.equal(parseAccountUsage(parsed, 'ws_cloud', 'month'), null)
  assert.equal(
    parseAccountUsage(
      { ...parsed, totals: { tokens: -1, costUsd: 0, models: [] } },
      'ws_cloud',
      'day'
    ),
    null
  )
})

test('fetch helpers call once without retry and classify errors without leaking raw text', async () => {
  const seen = []
  const call = async (data) => {
    seen.push(data)
    if (data.op === 'accountProfile') {
      return { op: 'accountProfile', emailVerified: true }
    }
    if (data.op === 'accountEntitlement') {
      return {
        op: 'accountEntitlement',
        workspaceId: data.workspaceId,
        planTier: 'free',
        effectivePlanTier: 'free',
        entitlementSource: 'free',
        checkoutPending: false,
        promotionalEntitlementEndsAt: null
      }
    }
    return {
      op: 'accountUsage',
      workspaceId: data.workspaceId,
      range: data.range,
      totals: { tokens: 0, costUsd: 0, models: [] }
    }
  }
  await fetchAccountProfile(call)
  await fetchAccountEntitlement(call, 'ws_cloud')
  await fetchAccountUsage(call, 'ws_cloud', 'total')
  assert.equal(seen.length, 3)

  await assert.rejects(
    fetchAccountProfile(async () => ({ bad: true })),
    /unconfirmed/
  )
  assert.equal(classifyAccountError(new Error('unauthorized')), 'unauthorized')
  assert.equal(classifyAccountError(new Error('raw token leak')), 'unknown')
  assert.equal(isAccountRevocationError('unauthorized'), true)
  assert.equal(isAccountRevocationError('stale'), true)
  assert.equal(isAccountRevocationError('closed'), true)
  assert.equal(isAccountRevocationError('busy'), false)
})
