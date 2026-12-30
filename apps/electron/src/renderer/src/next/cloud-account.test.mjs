import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyLoginStateUpdate,
  projectSafeLoginState,
  resolveAccountActions
} from './cloud-account-state.ts'

test('projectSafeLoginState drops session, attemptId, errorDetail, and unknown fields', () => {
  const projected = projectSafeLoginState({
    revision: 4,
    attemptId: 'att-secret',
    phase: 'authenticated',
    session: { token: 'bearer-secret', email: 'alice@example.org' },
    error: null,
    errorDetail: 'https://internal.example/callback?code=secret',
    extra: 'drop'
  })
  assert.deepEqual(projected, { revision: 4, phase: 'authenticated', error: null })
  assert.equal('session' in projected, false)
  assert.equal('attemptId' in projected, false)
  assert.equal('errorDetail' in projected, false)

  assert.equal(projectSafeLoginState({ revision: -1, phase: 'idle', error: null }), null)
  assert.equal(projectSafeLoginState({ revision: 1, phase: 'bogus', error: null }), null)
  assert.deepEqual(
    projectSafeLoginState({ revision: 2, phase: 'error', error: 'unexpected_raw_detail' }),
    { revision: 2, phase: 'error', error: 'exchange_failed' }
  )
})

test('applyLoginStateUpdate rejects stale revisions and triggers clear/reconnect on transitions', () => {
  const initial = applyLoginStateUpdate(null, { revision: 2, phase: 'idle', error: null })
  assert.deepEqual(initial, {
    accepted: true,
    next: { revision: 2, phase: 'idle', error: null },
    shouldClear: false,
    shouldReconnect: false
  })

  // Older revision from a late getLoginState reply is dropped.
  const stale = applyLoginStateUpdate(initial.next, {
    revision: 1,
    phase: 'authenticated',
    error: null
  })
  assert.equal(stale.accepted, false)
  assert.equal(stale.shouldReconnect, false)

  // Waiting does not prematurely reconnect.
  const waiting = applyLoginStateUpdate(initial.next, {
    revision: 3,
    phase: 'waiting',
    error: null
  })
  assert.equal(waiting.accepted, true)
  assert.equal(waiting.shouldClear, true)
  assert.equal(waiting.shouldReconnect, false)

  // Completing sign-in triggers reconnect to rebuild App Server authorization.
  const authed = applyLoginStateUpdate(waiting.next, {
    revision: 4,
    phase: 'authenticated',
    error: null
  })
  assert.equal(authed.accepted, true)
  assert.equal(authed.shouldClear, false)
  assert.equal(authed.shouldReconnect, true)

  const switching = { revision: 5, phase: 'waiting', error: null }
  for (const previous of [authed.next, null]) {
    const blocked = applyLoginStateUpdate(previous, switching)
    assert.equal(blocked.shouldClear, true)
    assert.equal(blocked.shouldReconnect, false)
    assert.equal(applyLoginStateUpdate(blocked.next, authed.next).accepted, false)
    const exchanging = applyLoginStateUpdate(blocked.next, {
      ...switching,
      phase: 'exchanging',
      revision: 6
    })
    assert.equal(exchanging.shouldReconnect, false)
    assert.equal(
      applyLoginStateUpdate(exchanging.next, {
        ...authed.next,
        revision: 7
      }).shouldReconnect,
      true
    )
  }

  // Leaving authenticated clears immediately and reconnects.
  const signedOut = applyLoginStateUpdate(authed.next, {
    revision: 5,
    phase: 'idle',
    error: null
  })
  assert.equal(signedOut.accepted, true)
  assert.equal(signedOut.shouldClear, true)
  assert.equal(signedOut.shouldReconnect, true)
})

test('resolveAccountActions shows sign out strictly when App Server account is verified', () => {
  assert.deepEqual(resolveAccountActions('verified', 'idle', null), {
    showSignOut: true,
    showSignIn: false,
    authPending: false,
    disabled: false
  })
  assert.deepEqual(resolveAccountActions('unverified', 'authenticated', null), {
    showSignOut: false,
    showSignIn: true,
    authPending: false,
    disabled: false
  })
  assert.deepEqual(resolveAccountActions('signedOut', 'waiting', null), {
    showSignOut: false,
    showSignIn: true,
    authPending: true,
    disabled: false
  })
  assert.equal(resolveAccountActions('signedOut', 'waiting', 'cancel').disabled, true)
  assert.equal(resolveAccountActions(null, 'exchanging', null).disabled, true)
  assert.deepEqual(resolveAccountActions(null, 'exchanging', 'signIn'), {
    showSignOut: false,
    showSignIn: true,
    authPending: true,
    disabled: true
  })
})
