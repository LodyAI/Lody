import { X509Certificate } from 'node:crypto'
import { resolveSelfhost, selfhostVerifier } from './e2e-selfhost.ts'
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
  assert.equal(headers.has('better-auth-cookie'), false)
  assert.equal(headers.get('authorization'), 'Bearer token')

  await fetch('https://example.test/api/auth/update-user', {
    method: 'POST',
    headers: {
      authorization: 'Bearer token',
      Cookie: '   '
    }
  })
  assert.equal(sentHeaders(calls[1]).has('cookie'), false)
  assert.equal(sentHeaders(calls[1]).has('better-auth-cookie'), false)
})

test('createDesktopAuthFetch moves a populated cookie header to Better-Auth-Cookie across init forms', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)
  const cookie = 'better-auth=abc; __Secure-better-auth=def'

  await fetch('https://example.test/api/auth/get-session', {
    headers: { cookie }
  })
  assert.equal(sentHeaders(calls[0]).has('cookie'), false)
  assert.equal(sentHeaders(calls[0]).get('better-auth-cookie'), cookie)

  await fetch('https://example.test/api/auth/update-user', {
    method: 'POST',
    headers: new Headers({
      cookie,
      'Better-Auth-Cookie': 'other=1'
    })
  })
  assert.equal(sentHeaders(calls[1]).has('cookie'), false)
  assert.equal(sentHeaders(calls[1]).get('better-auth-cookie'), `other=1; ${cookie}`)

  await fetch('https://example.test/api/auth/sign-out', {
    method: 'POST',
    headers: [
      ['Cookie', cookie],
      ['accept', 'application/json'],
      ['better-auth-cookie', cookie]
    ]
  })
  assert.equal(sentHeaders(calls[2]).has('cookie'), false)
  assert.equal(sentHeaders(calls[2]).get('better-auth-cookie'), cookie)
  assert.equal(sentHeaders(calls[2]).get('accept'), 'application/json')

  // No cookie header: preserve init reference untouched.
  const init = { headers: { authorization: 'Bearer tok' } }
  await fetch('https://example.test/api/auth/no-cookie', init)
  assert.equal(calls[3].init, init)
})

test('createDesktopAuthFetch drops an empty cookie header from Headers and array forms', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)

  const asHeaders = new Headers({ 'x-custom': 'v', cookie: '' })
  await fetch('https://example.test/a', { headers: asHeaders })
  const headersInit = sentHeaders(calls[0])
  assert.equal(headersInit.has('cookie'), false)
  assert.equal(headersInit.has('better-auth-cookie'), false)
  assert.equal(headersInit.get('x-custom'), 'v')

  await fetch('https://example.test/b', {
    headers: [
      ['Cookie', '   '],
      ['accept', 'application/json']
    ]
  })
  const arrayInit = sentHeaders(calls[1])
  assert.equal(arrayInit.has('cookie'), false)
  assert.equal(arrayInit.has('better-auth-cookie'), false)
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
  assert.equal(headers.has('better-auth-cookie'), false)
  assert.equal(headers.get('content-type'), 'application/json')

  const overridden = new Request('https://example.test/api/auth/update-user', {
    method: 'POST',
    headers: { cookie: 'stale=1' }
  })
  await fetch(overridden, { headers: { authorization: 'Bearer token', cookie: '' } })
  assert.equal(sentHeaders(calls[1]).has('cookie'), false)
  assert.equal(sentHeaders(calls[1]).has('better-auth-cookie'), false)
  assert.equal(sentHeaders(calls[1]).get('authorization'), 'Bearer token')
})

test('createDesktopAuthFetch moves a populated cookie header from a POST Request and keeps cookieless Requests untouched', async () => {
  const { transport, calls } = captureTransport()
  const fetch = createDesktopAuthFetch(transport)
  const request = new Request('https://example.test/api/auth/update-user', {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'better-auth=abc' },
    body: JSON.stringify({ name: 'Ada' })
  })
  await fetch(request)
  assert.equal(calls[0].input instanceof Request, true)
  assert.equal(calls[0].input.method, 'POST')
  assert.equal(await calls[0].input.text(), '{"name":"Ada"}')
  assert.equal(sentHeaders(calls[0]).has('cookie'), false)
  assert.equal(sentHeaders(calls[0]).get('better-auth-cookie'), 'better-auth=abc')
  assert.equal(sentHeaders(calls[0]).get('content-type'), 'application/json')

  const withoutCookie = new Request('https://example.test/keep', {
    headers: { authorization: 'Bearer tok' }
  })
  await fetch(withoutCookie)
  assert.equal(calls[1].input, withoutCookie)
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

test('createDesktopAuthFetch mirrors Set-Better-Auth-Cookie into Set-Cookie when no session Set-Cookie is present', async () => {
  const mirrored =
    'better-auth.session_token=synthetic-token.sig; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600'
  const fetch = createDesktopAuthFetch({
    whenReady: async () => undefined,
    fetch: async () =>
      Response.json(
        { ok: true },
        {
          status: 201,
          headers: { 'Set-Better-Auth-Cookie': mirrored }
        }
      )
  })
  const response = await fetch('https://example.test/api/auth/sign-in/email', { method: 'POST' })
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { ok: true })
  assert.equal(response.headers.get('set-better-auth-cookie'), mirrored)
  assert.equal(response.headers.get('set-cookie'), mirrored)
})

test('createDesktopAuthFetch mirrors Set-Better-Auth-Cookie deletion on 204 null-body responses without throwing', async () => {
  const cleared = 'better-auth.session_token=; Path=/; HttpOnly; Max-Age=0'
  const fetch = createDesktopAuthFetch({
    whenReady: async () => undefined,
    fetch: async () =>
      new Response(null, {
        status: 204,
        headers: { 'Set-Better-Auth-Cookie': cleared }
      })
  })
  const response = await fetch('https://example.test/api/auth/sign-out', { method: 'POST' })
  assert.equal(response.status, 204)
  assert.equal(response.body, null)
  assert.equal(response.headers.get('set-cookie'), cleared)
  assert.equal(response.headers.get('set-better-auth-cookie'), cleared)
})

test('createDesktopAuthFetch leaves responses with an existing identical or session Set-Cookie untouched', async () => {
  const mirrored = 'better-auth.session_token=synthetic-token.sig; Path=/; HttpOnly'
  const identical = Response.json(
    { ok: true },
    {
      headers: {
        'Set-Cookie': mirrored,
        'Set-Better-Auth-Cookie': mirrored
      }
    }
  )
  const otherSession = Response.json(
    { ok: true },
    {
      headers: {
        'Set-Cookie': '__Secure-better-auth.session_token=newer-token; Path=/; HttpOnly',
        'Set-Better-Auth-Cookie': mirrored
      }
    }
  )
  let next = identical
  const fetch = createDesktopAuthFetch({
    whenReady: async () => undefined,
    fetch: async () => next
  })
  assert.equal(await fetch('https://example.test/a'), identical)
  next = otherSession
  assert.equal(await fetch('https://example.test/b'), otherSession)
})

test('createDesktopAuthFetch appends mirrored Set-Better-Auth-Cookie alongside unrelated proxy Set-Cookie', async () => {
  const proxyCookie = '__cf_bm=synthetic-proxy; Path=/; HttpOnly'
  const mirrored = 'better-auth.session_token=synthetic-token.sig; Path=/; HttpOnly'
  const fetch = createDesktopAuthFetch({
    whenReady: async () => undefined,
    fetch: async () =>
      Response.json(
        { ok: true },
        {
          headers: {
            'Set-Cookie': proxyCookie,
            'Set-Better-Auth-Cookie': mirrored
          }
        }
      )
  })
  const response = await fetch('https://example.test/api/auth/sign-in/email', { method: 'POST' })
  assert.deepEqual(response.headers.getSetCookie(), [proxyCookie, mirrored])
})

test('self-host Chromium trust requires a current, directly signed server certificate for this host', () => {
  const ca = `-----BEGIN CERTIFICATE-----
MIIBrDCCAVOgAwIBAgIUEEOSYTGV2Naf+rkqVr3HUIrvILYwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZRWxlY3Ryb24gU2VsZmhvc3QgVGVzdCBDQTAeFw0yNjEyMTYw
NDE2NTdaFw0zNjEyMTMwNDE2NTdaMCQxIjAgBgNVBAMMGUVsZWN0cm9uIFNlbGZo
b3N0IFRlc3QgQ0EwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATjviF+PCKnpgQM
XXy4abprmzGA4mTStgiaDCTOgHtyyR6r8rAjjtTv611CfOlknl/hZoN3zytSYNf5
GtuXYPgvo2MwYTAdBgNVHQ4EFgQUgZTTRIUjcxSLvbKZlAF+tEuxqikwHwYDVR0j
BBgwFoAUgZTTRIUjcxSLvbKZlAF+tEuxqikwDwYDVR0TAQH/BAUwAwEB/zAOBgNV
HQ8BAf8EBAMCAQYwCgYIKoZIzj0EAwIDRwAwRAIgb4WIHy4DHn46xCv0mOgpO122
1pIrKDD+XYizKA5DOYcCICsiu0hYoRGLQPoj7Z6ggCHcWaleqVQG6sUOfYZBrEVb
-----END CERTIFICATE-----`
  const leaf = `-----BEGIN CERTIFICATE-----
MIIByTCCAXCgAwIBAgIUXJJiJYzvSvEVIyFBKyfuTMbG5CcwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZRWxlY3Ryb24gU2VsZmhvc3QgVGVzdCBDQTAeFw0yNjEyMTYw
NDE2NTdaFw0yNzEyMTYwNDE2NTdaMBQxEjAQBgNVBAMMCTEyNy4wLjAuMTBZMBMG
ByqGSM49AgEGCCqGSM49AwEHA0IABLgHQhcoB4oCiOd4RVRg1qOk6fhC5mxYofPz
Jpf06ZxF7ZCNUaj9YuoS1kw75QH722ivq/A1qf74JUPVcTps/UOjgY8wgYwwCQYD
VR0TBAIwADAaBgNVHREEEzARhwR/AAABgglsb2NhbGhvc3QwEwYDVR0lBAwwCgYI
KwYBBQUHAwEwDgYDVR0PAQH/BAQDAgWgMB0GA1UdDgQWBBQ7xdSFRQ7fyIflLP5g
29ZcaIgE1DAfBgNVHSMEGDAWgBSBlNNEhSNzFIu9spmUAX60S7GqKTAKBggqhkjO
PQQDAgNHADBEAiAZ9ScXBN7T0lk99oPfRJf28RYrV0KllpS7jXVZUWVOPwIgePyQ
naqSA8OeAvIxTHm2ttIuYkOYe0ku4GpAD4K1p2A=
-----END CERTIFICATE-----`
  const endpoints = resolveSelfhost('cloud', false, {
    LODY_E2E_SELFHOST_URL: 'https://127.0.0.1:8443',
    LODY_E2E_SELFHOST_SITE_URL: 'https://other.localhost:8444',
    LODY_E2E_SELFHOST_WORKER_URL: 'http://localhost:8080'
  })
  let time = Date.UTC(2027, 0, 1)
  const verify = selfhostVerifier(endpoints, ca, () => time)
  function result(hostname, data, errorCode = -202) {
    let code
    verify({ hostname, certificate: { data }, errorCode }, (value) => {
      code = value
    })
    return code
  }
  assert.equal(result('127.0.0.1', leaf), 0)
  assert.equal(result('localhost', leaf), -3)
  assert.equal(result('example.org', leaf), -3)
  assert.equal(result('other.localhost', leaf), -2)
  assert.equal(result('127.0.0.1', leaf, -206), -2)
  assert.equal(result('127.0.0.1', 'malformed'), -2)
  assert.equal(result('127.0.0.1', ca), -2)
  const forged = new X509Certificate(leaf).raw
  forged[forged.length - 1] ^= 1
  assert.equal(result('127.0.0.1', new X509Certificate(forged).toString(), 0), -2)
  time = Date.UTC(2028, 0, 1)
  assert.equal(result('127.0.0.1', leaf), -2)
  assert.throws(() => selfhostVerifier(endpoints, leaf), /self-signed CA/)
})

test('unpackaged cloud selfhost accepts a distinct loopback Streams origin only', () => {
  const local = {
    LODY_E2E_SELFHOST_URL: 'https://127.0.0.1:4530',
    LODY_E2E_SELFHOST_WORKER_URL: 'https://127.0.0.1:4533'
  }
  assert.equal(
    resolveSelfhost('cloud', false, local).VITE_LORO_STREAMS_BASE_URL,
    local.LODY_E2E_SELFHOST_WORKER_URL
  )
  const split = { ...local, LODY_E2E_SELFHOST_STREAMS_URL: 'https://127.0.0.1:19383/' }
  const resolved = resolveSelfhost('cloud', false, split)
  assert.equal(resolved.VITE_LORO_STREAMS_BASE_URL, 'https://127.0.0.1:19383')
  assert.equal(resolved.VITE_SERVER_URL, local.LODY_E2E_SELFHOST_WORKER_URL)
  assert.equal(resolveSelfhost('cloud', true, split), null)
  assert.equal(resolveSelfhost('local', false, split), null)
  for (const url of ['https://streams.example.com:443', 'https://127.0.0.1:1234/path']) {
    assert.throws(
      () => resolveSelfhost('cloud', false, { ...local, LODY_E2E_SELFHOST_STREAMS_URL: url }),
      /loopback/
    )
  }
})
