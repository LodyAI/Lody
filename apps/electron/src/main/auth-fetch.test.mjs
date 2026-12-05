import assert from 'node:assert/strict'
import test from 'node:test'
import { createDesktopAuthFetch } from './auth-fetch.ts'

function captureTransport() {
  const calls = []
  return {
    transport: {
      whenReady: async () => undefined,
      fetch: async (input, init) => {
        calls.push({ input, init })
        return new Response(null, { status: 200 })
      }
    },
    calls
  }
}

function sentHeaders(call) {
  if (call.init?.headers !== undefined) return new Headers(call.init.headers)
  if (call.input instanceof Request) return call.input.headers
  return new Headers()
}

test('createDesktopAuthFetch drops empty or whitespace-only cookie headers from record init.headers', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)
  await fetch('https://example.test/api/auth/update-user', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer token',
      cookie: ''
    }
  })
  const headers = sentHeaders(calls[0])
  assert.equal(headers.has('cookie'), false)
  assert.equal(headers.get('authorization'), 'Bearer token')

  await fetch('https://example.test/api/auth/update-user', {
    method: 'POST',
    headers: {
      authorization: 'Bearer token',
      Cookie: '   '
    }
  })
  assert.equal(sentHeaders(calls[1]).has('cookie'), false)
})

test('createDesktopAuthFetch keeps a populated cookie header and preserves init reference', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)
  const init = {
    headers: { cookie: 'better-auth=abc; __Secure-better-auth=def' }
  }
  await fetch('https://example.test/api/auth/get-session', init)
  assert.equal(calls[0].init, init)
  assert.equal(sentHeaders(calls[0]).get('cookie'), 'better-auth=abc; __Secure-better-auth=def')
})

test('createDesktopAuthFetch drops an empty cookie header from Headers and array forms', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)

  const asHeaders = new Headers({ 'x-custom': 'v', cookie: '' })
  await fetch('https://example.test/a', { headers: asHeaders })
  const headersInit = sentHeaders(calls[0])
  assert.equal(headersInit.has('cookie'), false)
  assert.equal(headersInit.get('x-custom'), 'v')

  await fetch('https://example.test/b', {
    headers: [
      ['Cookie', '   '],
      ['accept', 'application/json']
    ]
  })
  const arrayInit = sentHeaders(calls[1])
  assert.equal(arrayInit.has('cookie'), false)
  assert.equal(arrayInit.get('accept'), 'application/json')
})

test('createDesktopAuthFetch drops an empty cookie header carried on a POST Request while keeping method and body', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)
  const request = new Request('https://example.test/api/auth/organization/delete', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: '' },
    body: JSON.stringify({ organizationId: 'org-1' })
  })
  await fetch(request)
  assert.equal(calls[0].input instanceof Request, true)
  assert.equal(calls[0].input.method, 'POST')
  assert.equal(await calls[0].input.text(), '{"organizationId":"org-1"}')
  const headers = sentHeaders(calls[0])
  assert.equal(headers.has('cookie'), false)
  assert.equal(headers.get('content-type'), 'application/json')

  const overridden = new Request('https://example.test/api/auth/update-user', {
    method: 'POST',
    headers: { cookie: 'stale=1' }
  })
  await fetch(overridden, { headers: { authorization: 'Bearer token', cookie: '' } })
  assert.equal(sentHeaders(calls[1]).has('cookie'), false)
  assert.equal(sentHeaders(calls[1]).get('authorization'), 'Bearer token')
})

test('createDesktopAuthFetch keeps a Request with a populated cookie header untouched', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)
  const request = new Request('https://example.test/keep', {
    headers: { cookie: 'better-auth=abc' }
  })
  await fetch(request)
  assert.equal(calls[0].input, request)
  assert.equal(sentHeaders(calls[0]).get('cookie'), 'better-auth=abc')
})

test('createDesktopAuthFetch preserves abort behavior and URL stringification', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)

  const aborted = new AbortController()
  aborted.abort(new Error('stop'))
  await assert.rejects(fetch('https://example.test/aborted', { signal: aborted.signal }), /stop/)
  assert.equal(calls.length, 0)

  await fetch(new URL('https://example.test/url'), { signal: new AbortController().signal })
  assert.equal(calls[0].input, 'https://example.test/url')
})
