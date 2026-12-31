import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canShowWorkspaceStatus,
  disconnectReasonKey,
  shouldAutoReconnect
} from './connection-status.ts'

void test('shouldAutoReconnect blocks automatic retries after revocation', () => {
  assert.equal(shouldAutoReconnect('disconnected', 'lost', 0), true)
  assert.equal(shouldAutoReconnect('disconnected', 'failed', 2), true)
  assert.equal(shouldAutoReconnect('disconnected', null, 1), true)
  assert.equal(shouldAutoReconnect('disconnected', 'lost', 3), false)
  assert.equal(shouldAutoReconnect('disconnected', 'revoked', 0), false)
  assert.equal(shouldAutoReconnect('disconnected', 'revoked', 1), false)
  assert.equal(shouldAutoReconnect('connecting', 'lost', 0), false)
  assert.equal(shouldAutoReconnect('connected', null, 0), false)
})

void test('disconnectReasonKey and canShowWorkspaceStatus isolate revoked state from active workspace', () => {
  assert.equal(disconnectReasonKey('disconnected', 'revoked'), 'revoked')
  assert.equal(disconnectReasonKey('disconnected', 'lost'), 'lost')
  assert.equal(disconnectReasonKey('disconnected', 'failed'), 'failed')
  assert.equal(disconnectReasonKey('disconnected', null), null)
  assert.equal(disconnectReasonKey('connecting', 'revoked'), null)
  assert.equal(disconnectReasonKey('connected', 'revoked'), null)

  assert.equal(canShowWorkspaceStatus('connected', null, true), true)
  assert.equal(canShowWorkspaceStatus('connected', null, false), false)
  assert.equal(canShowWorkspaceStatus('connected', 'revoked', true), false)
  assert.equal(canShowWorkspaceStatus('disconnected', 'revoked', true), false)
  assert.equal(canShowWorkspaceStatus('disconnected', 'lost', true), false)
  assert.equal(canShowWorkspaceStatus('connecting', null, true), false)
})
