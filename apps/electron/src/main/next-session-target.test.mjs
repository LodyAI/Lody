import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MAX_NEXT_TARGET_ID_BYTES,
  dispatchDeepLinkToRenderer,
  nextSessionTargetKey,
  parseNextSessionTarget,
  prepareDeepLinkDispatch,
  sendPreparedDeepLink
} from './next-session-target.ts'

const NORMAL = { next: false, nextCloud: false }
const NEXT_LOCAL = { next: true, nextCloud: false }
const NEXT_CLOUD = { next: true, nextCloud: true }

function makeSender() {
  const sent = []
  return {
    sent,
    send(channel, payload) {
      sent.push({ channel, payload })
    }
  }
}

void test('parseNextSessionTarget accepts only strict root session links up to 128-byte IDs', () => {
  for (const scheme of ['lody', 'lody-oss', 'ai.lody.stable', 'ai.lody.nightly']) {
    assert.deepEqual(parseNextSessionTarget(`${scheme}://session/sess-1`), {
      workspaceId: null,
      sessionId: 'sess-1'
    })
    assert.deepEqual(parseNextSessionTarget(`${scheme}://session/sess_2?workspace=lw_abc`), {
      workspaceId: 'lw_abc',
      sessionId: 'sess_2'
    })
  }
  const maxId = 's'.repeat(MAX_NEXT_TARGET_ID_BYTES)
  const maxWs = 'w'.repeat(MAX_NEXT_TARGET_ID_BYTES)
  assert.deepEqual(parseNextSessionTarget(`lody://session/${maxId}?workspace=${maxWs}`), {
    workspaceId: maxWs,
    sessionId: maxId
  })
  assert.equal(
    nextSessionTargetKey(parseNextSessionTarget('lody://session/s1')),
    nextSessionTargetKey(parseNextSessionTarget('lody-oss://session/s1'))
  )
  assert.notEqual(
    nextSessionTargetKey(parseNextSessionTarget('lody://session/s1')),
    nextSessionTargetKey(parseNextSessionTarget('lody://session/s1?workspace=lw_1'))
  )
})

void test('parseNextSessionTarget rejects legacy, tab, >128-byte IDs, empty &, credentials, and extra params', () => {
  const overId = 's'.repeat(MAX_NEXT_TARGET_ID_BYTES + 1)
  const overWs = 'w'.repeat(MAX_NEXT_TARGET_ID_BYTES + 1)
  const rejected = [
    '',
    'session://sess-1',
    `lody://session/${overId}`,
    `lody://session/sess-1?workspace=${overWs}`,
    'lody://session/root?tab=child-1',
    'lody://session/root?workspace=lw_1&tab=child-1',
    'lody://session/sess-1?workspace=lw_1&extra=1',
    'lody://session/sess-1?workspace=lw_1&workspace=lw_2',
    'lody://session/sess-1?extra=1',
    'lody://session/sess-1?',
    'lody://session/sess-1?&',
    'lody://session/sess-1?&&',
    'lody://session/sess-1?workspace=',
    'lody://session/sess-1?workspace=lw_1&',
    'lody://session/sess-1?workspace=lw_1&&',
    'lody://session/sess-1?&workspace=lw_1',
    'lody://user:pass@session/sess-1',
    'lody://session:8080/sess-1',
    'lody://session/sess-1#frag',
    'lody://session/sess%201',
    'lody://session/a/../b',
    'lody://session/sess\\1',
    'lody://session/sess-1 ',
    'lody://chat/new?prompt=hi',
    'lody://provider/import?data=abc',
    'lody://settings/general',
    'lody://today/local%3Ame/2026-12-31?workspace=lw_1',
    'ai.lody.stable://auth/callback#token=secret',
    'unknown://session/sess-1',
    `lody://session/${'a'.repeat(8192)}`
  ]
  for (const raw of rejected) {
    assert.equal(parseNextSessionTarget(raw), null, `should reject: ${raw}`)
    assert.equal(prepareDeepLinkDispatch(raw, NEXT_LOCAL).kind, 'ignored')
    assert.equal(prepareDeepLinkDispatch(raw, NEXT_CLOUD).kind, 'ignored')
    assert.equal(prepareDeepLinkDispatch(raw, NORMAL).kind, 'raw')
  }
})

void test('prepareDeepLinkDispatch and sendPreparedDeepLink never emit raw app.deepLink in Next modes', () => {
  const validWithWs = 'lody://session/sess-1?workspace=lw_local'
  const validNoWs = 'lody://session/sess-2'
  const authUrl = 'ai.lody.stable://auth/callback#token=secret'
  const trailingAmp = 'lody://session/sess-3?workspace=lw_local&'

  const normal = makeSender()
  assert.equal(dispatchDeepLinkToRenderer(normal, validWithWs, NORMAL), 'raw')
  assert.deepEqual(normal.sent, [{ channel: 'app.deepLink', payload: validWithWs }])

  const local = makeSender()
  const preparedWs = prepareDeepLinkDispatch(validWithWs, NEXT_LOCAL)
  assert.equal(preparedWs.kind, 'next')
  assert.equal(sendPreparedDeepLink(local, preparedWs), 'next')
  assert.equal(dispatchDeepLinkToRenderer(local, validNoWs, NEXT_LOCAL), 'next')
  assert.equal(dispatchDeepLinkToRenderer(local, authUrl, NEXT_LOCAL), 'ignored')
  assert.equal(dispatchDeepLinkToRenderer(local, trailingAmp, NEXT_LOCAL), 'ignored')
  assert.deepEqual(local.sent, [
    {
      channel: 'app.nextSessionTarget',
      payload: { workspaceId: 'lw_local', sessionId: 'sess-1' }
    },
    {
      channel: 'app.nextSessionTarget',
      payload: { workspaceId: null, sessionId: 'sess-2' }
    }
  ])

  const cloud = makeSender()
  assert.equal(dispatchDeepLinkToRenderer(cloud, validWithWs, NEXT_CLOUD), 'ignored')
  assert.equal(dispatchDeepLinkToRenderer(cloud, validNoWs, NEXT_CLOUD), 'ignored')
  assert.equal(dispatchDeepLinkToRenderer(cloud, authUrl, NEXT_CLOUD), 'ignored')
  assert.deepEqual(cloud.sent, [])
})
