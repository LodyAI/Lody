import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { betterAuth } from 'better-auth'
import { createAuthClient } from 'better-auth/client'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { electron } from '@better-auth/electron'
import { crossDomainClient } from '@convex-dev/better-auth/client/plugins'
import { createDesktopAuthFetch } from '../../main/auth-fetch.ts'
import {
  DesktopLogin,
  attachSelftestAuthCallbackStdin,
  isSelftestAuthCallbackStdinEnabled,
  parseManualLoginCallbackUrl,
  readDesktopLoginCallback,
  redactNextCloudLoginState,
  submitManualLoginCallbackUrl
} from '../../main/services/desktop-login.ts'
import { createAuthQueryStore } from './auth-query-generation.ts'
import { acquireAuthSessionStore } from '../../../../../packages/components/src/lib/auth-session-store.ts'
import {
  BoundaryDecodeError,
  decodeBetterAuthOrganizations,
  decodeBetterAuthSession
} from '../../../../../packages/shared/src/boundary-decode.ts'

const session = { session: { token: 'synthetic-session' }, user: { id: 'synthetic-user' } }

void test('desktop auth waits for app readiness and preserves the cookie plugin round trip', async () => {
  const ready = deferred()
  const waitingForReady = deferred()
  let appReady = false
  const storage = new Map()
  const cookie = 'better-auth.session_token=synthetic-session'
  const client = createAuthClient({
    baseURL: 'https://auth.example.test',
    plugins: [
      crossDomainClient({
        storage: {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, value) => storage.set(key, value)
        }
      })
    ],
    fetchOptions: {
      customFetchImpl: createDesktopAuthFetch({
        whenReady: () => {
          waitingForReady.resolve()
          return ready.promise
        },
        fetch: async (input, init) => {
          assert.equal(appReady, true)
          const request = new Request(input, init)
          assert.equal(request.credentials, 'omit')
          if (new URL(request.url).pathname.endsWith('/electron/token')) {
            assert.equal(request.method, 'POST')
            assert.deepEqual(await request.json(), { token: 'synthetic-code' })
            return Response.json(session, {
              headers: { 'set-better-auth-cookie': `${cookie}; Path=/; HttpOnly; Max-Age=3600` }
            })
          }
          // The next authenticated read must use the cookie saved by Better Auth.
          return Response.json(
            request.headers.get('Better-Auth-Cookie')?.includes(cookie) ? session : null
          )
        }
      })
    }
  })
  const pending = client.$fetch('/electron/token', {
    method: 'POST',
    body: { token: 'synthetic-code' },
    throw: true
  })
  await waitingForReady.promise
  assert.equal(storage.size, 0)
  appReady = true
  ready.resolve('ready')
  assert.deepEqual(await pending, session)
  assert.ok(client.getCookie().includes(cookie))
  const restored = await client.getSession({ query: { disableCookieCache: true } })
  assert.deepEqual(restored.data, session)
})

void test('Nightly login selects its callback channel and rejects callbacks addressed to Stable', async (t) => {
  const { login, browser, callback } = harness(t, { channel: 'nightly' })
  await login.start()
  assert.equal(browser[0].client_id, 'electron')
  assert.equal(browser[0].desktop_channel, 'nightly')
  const token = callback()
  assert.equal(
    readDesktopLoginCallback(`lody://auth/callback#token=${token}`, 'ai.lody.nightly'),
    null
  )
  assert.equal(readDesktopLoginCallback(`ai.lody.nightly://auth/callback#token=${token}`), null)
  const accepted = readDesktopLoginCallback(
    `ai.lody.nightly://auth/callback#token=${token}`,
    'ai.lody.nightly'
  )
  assert.equal(accepted, token)
  await login.complete(accepted)
  assert.equal(login.getState().phase, 'authenticated')
})
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function harness(t, overrides = {}) {
  const browser = []
  const snapshots = []
  const login = new DesktopLogin({
    openBrowser: async (query) => {
      browser.push(query)
    },
    exchange: async (body) => {
      assert.equal(
        createHash('sha256').update(body.code_verifier).digest('base64url'),
        browser.at(-1).code_challenge
      )
      assert.equal(body.state, browser.at(-1).state)
      return session
    },
    publish: (state) => snapshots.push(state),
    authenticated: () => {},
    ...overrides
  })
  t.after(() => login.cancel())
  const callback = (query = browser.at(-1)) =>
    Buffer.from(JSON.stringify({ identifier: 'synthetic-code', state: query.state })).toString(
      'base64url'
    )
  return { login, browser, snapshots, callback }
}

for (const channel of ['stable', 'nightly']) {
  void test(`the pinned Better Auth endpoint accepts ${channel} PKCE and returns a usable desktop session`, async (t) => {
    const server = betterAuth({
      baseURL: 'https://auth.example.test',
      secret: 'synthetic-test-secret-not-a-real-secret-123456789',
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      emailAndPassword: { enabled: true },
      plugins: [electron()]
    })
    const signup = await server.api.signUpEmail({
      body: {
        email: 'synthetic@example.test',
        password: 'synthetic-password-123',
        name: 'Synthetic'
      },
      returnHeaders: true
    })
    const headers = new Headers({
      cookie: signup.headers
        .getSetCookie()
        .map((value) => value.split(';')[0])
        .join('; ')
    })
    const { login, browser } = harness(t, {
      channel,
      exchange: async (body) => {
        const result = await server.api.electronToken({ body })
        return { session: { token: result.token }, user: result.user }
      }
    })
    await login.start()
    const transferred = await server.api.electronTransferUser({
      body: {},
      query: browser[0],
      headers
    })
    const token = Buffer.from(
      JSON.stringify({
        identifier: transferred.electron_authorization_code,
        state: browser[0].state
      })
    ).toString('base64url')
    await login.complete(token)
    assert.equal(login.getState().phase, 'authenticated')
    assert.equal(login.getState().session.user.id, signup.response.user.id)
    assert.ok(login.getState().session.session.token)
    await login.complete(token)
    assert.equal(login.getState().phase, 'authenticated')
  })
}

void test('duplicate callbacks during and after completion keep the established identity', async (t) => {
  const gate = deferred()
  let consumed = false
  const { login, callback } = harness(t, {
    exchange: async () => {
      if (consumed) throw new Error('one-time code was redeemed twice')
      consumed = true
      return await gate.promise
    }
  })
  await login.start()
  const token = callback()
  const first = login.complete(token)
  const second = login.complete(token)
  gate.resolve(session)
  await Promise.all([first, second])
  const committed = login.getState()
  await login.complete(token)
  assert.equal(login.getState(), committed)
  assert.equal(committed.phase, 'authenticated')
})

void test('an older browser tab cannot replace a newer attempt or its completed session', async (t) => {
  const { login, browser, callback } = harness(t)
  await login.start()
  const old = callback()
  await login.start()
  assert.notEqual(browser[0].state, browser[1].state)
  const waiting = login.getState()
  await login.complete(old)
  assert.equal(login.getState(), waiting)
  await login.complete(callback())
  const committed = login.getState()
  await login.complete(old)
  assert.equal(login.getState(), committed)
})

void test('sign-out invalidates late exchange success without resurrecting identity', async (t) => {
  const gate = deferred()
  const { login, callback } = harness(t, { exchange: async () => gate.promise })
  await login.start()
  const completion = login.complete(callback())
  login.cancel()
  gate.resolve(session)
  await completion
  assert.equal(login.getState().phase, 'idle')
  assert.equal(login.getState().session, null)
})

void test('exchange timeout is visible, never reuses its code, and ignores late success', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = deferred()
  const { login, callback } = harness(t, { exchange: async () => gate.promise })
  await login.start()
  const token = callback()
  const completion = login.complete(token)
  t.mock.timers.tick(25_000)
  await completion
  assert.equal(login.getState().error, 'exchange_timeout')
  await login.complete(token)
  assert.equal(login.getState().phase, 'error')
  gate.resolve(session)
  await gate.promise
  assert.equal(login.getState().session, null)
})

void test('browser launch errors and expired waiting attempts settle with actionable errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failed = harness(t, {
    openBrowser: async () => {
      throw new Error('OS refused')
    }
  })
  await failed.login.start()
  assert.equal(failed.login.getState().error, 'browser_open_failed')
  const { login, callback } = harness(t)
  await login.start()
  t.mock.timers.tick(300_000)
  await login.complete(callback())
  assert.equal(login.getState().error, 'authorization_expired')
  assert.equal(login.getState().session, null)
})

void test('exchange failures carry a credential-free, actionable detail', async (t) => {
  const server = betterAuth({
    baseURL: 'https://auth.example.test',
    secret: 'synthetic-test-secret-not-a-real-secret-123456789',
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    plugins: [electron()]
  })
  const client = createAuthClient({
    baseURL: 'https://auth.example.test',
    fetchOptions: { customFetchImpl: (input, init) => server.handler(new Request(input, init)) }
  })
  const reports = []
  const rejected = harness(t, {
    exchange: async (body, signal) =>
      await client.$fetch('/electron/token', { method: 'POST', body, signal, throw: true }),
    reportFailure: (report) => reports.push(report)
  })
  await rejected.login.start()
  // An unknown/expired one-time code, as a real Better Auth 1.5.5 server rejects it.
  await rejected.login.complete(rejected.callback())
  const state = rejected.login.getState()
  assert.equal(state.error, 'exchange_rejected')
  assert.match(state.errorDetail, /^HTTP 4\d\d INVALID_TOKEN /)
  assert.equal(reports.length, 1)
  assert.deepEqual(
    { error: reports[0].error, phase: reports[0].phase, detail: reports[0].detail },
    { error: 'exchange_rejected', phase: 'exchanging', detail: state.errorDetail }
  )
  for (const secret of ['synthetic-code', rejected.browser[0].state]) {
    assert.ok(!state.errorDetail.includes(secret))
  }

  const offline = harness(t, {
    exchange: async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
    }
  })
  await offline.login.start()
  await offline.login.complete(offline.callback())
  assert.equal(offline.login.getState().error, 'exchange_failed')
  assert.equal(offline.login.getState().errorDetail, 'TypeError: fetch failed ENOTFOUND')

  // A fresh attempt clears the previous failure's detail.
  await offline.login.start()
  assert.equal(offline.login.getState().errorDetail, null)
})

void test('failure preserves an already authenticated session', async (t) => {
  let fail = false
  const { login, callback } = harness(t, {
    exchange: async () => {
      if (fail) throw new Error('unavailable')
      return session
    }
  })
  await login.start()
  await login.complete(callback())
  fail = true
  await login.start()
  await login.complete(callback())
  assert.equal(login.getState().error, 'exchange_failed')
  assert.equal(login.getState().session, session)
})

void test('a callback after process restart asks for a fresh login and validates its shape', async (t) => {
  const { login } = harness(t)
  await login.complete('malformed')
  assert.equal(login.getState().phase, 'idle')
  await login.complete(
    Buffer.from(JSON.stringify({ identifier: 'code', state: 'old-process' })).toString('base64url')
  )
  assert.equal(login.getState().error, 'restart_required')
  assert.equal(readDesktopLoginCallback('lody://auth/callback#token=abc'), 'abc')
  assert.equal(readDesktopLoginCallback('lody://auth/callback/#token=abc'), 'abc')
  assert.equal(
    readDesktopLoginCallback('AI.LODY.STABLE://auth/callback/#token=abc', 'ai.lody.stable'),
    'abc'
  )
  assert.equal(readDesktopLoginCallback('https://auth/callback#token=abc'), null)
  assert.equal(readDesktopLoginCallback('lody://other/callback#token=abc'), null)
  assert.equal(readDesktopLoginCallback('lody://auth/callback/extra#token=abc'), null)
  assert.equal(readDesktopLoginCallback('lody://auth/callback?unexpected=1#token=abc'), null)
})

void test('redactNextCloudLoginState strips session, raw error details, and unknown fields', () => {
  const raw = {
    revision: 4,
    attemptId: 'att-1',
    phase: 'authenticated',
    session,
    error: 'exchange_failed',
    errorDetail: 'HTTP 401 token=secret-value cookie=abc',
    extraSecret: 'must-not-leak'
  }
  const redacted = redactNextCloudLoginState(raw)
  assert.deepEqual(Object.keys(redacted).sort(), [
    'attemptId',
    'error',
    'errorDetail',
    'phase',
    'revision',
    'session'
  ])
  assert.deepEqual(redacted, {
    revision: 4,
    attemptId: 'att-1',
    phase: 'authenticated',
    session: null,
    error: 'exchange_failed',
    errorDetail: null
  })
  assert.equal(raw.session, session)
})

void test('desktop session query store exposes $store.atoms.session for shared external session consumers', async () => {
  const initialGate = deferred()
  const refetchGate = deferred()
  const committedResponses = []
  let requests = 0

  const sessionStore = createAuthQueryStore(
    'getSession',
    async () => {
      requests += 1
      return requests === 1 ? await initialGate.promise : await refetchGate.promise
    },
    {
      decode: (raw) => decodeBetterAuthSession('test.getSession', raw),
      onCommit: (response) => committedResponses.push(response)
    }
  )

  const adapter = {
    $store: {
      atoms: {
        session: sessionStore.atom
      }
    }
  }

  const convexConsumer = acquireAuthSessionStore(adapter)
  const stableConsumer = acquireAuthSessionStore(adapter)

  assert.equal(requests, 0)
  assert.equal(convexConsumer.getSnapshot().isPending, true)
  assert.equal(convexConsumer.getSnapshot().data, null)
  assert.equal(convexConsumer.getSnapshot(), stableConsumer.getSnapshot())

  const convexNotifications = []
  const stableNotifications = []
  const stopConvexListen = convexConsumer.subscribe(() => {
    convexNotifications.push(convexConsumer.getSnapshot())
  })
  const stopStableListen = stableConsumer.subscribe(() => {
    stableNotifications.push(stableConsumer.getSnapshot())
  })

  convexConsumer.start()
  stableConsumer.start()
  assert.equal(requests, 1)
  assert.equal(convexNotifications.length, 0)

  initialGate.resolve({ data: null, error: null })
  await initialGate.promise
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(convexConsumer.getSnapshot().isPending, false)
  assert.equal(convexConsumer.getSnapshot().data, null)
  assert.equal(stableConsumer.getSnapshot(), convexConsumer.getSnapshot())
  assert.equal(committedResponses.length, 1)

  sessionStore.beginPending()
  assert.equal(convexConsumer.getSnapshot().isPending, true)
  assert.equal(convexConsumer.getSnapshot().data, null)

  const authenticated = {
    session: { id: 'session-nightly', token: 'desktop-token' },
    user: { id: 'user-nightly' }
  }
  sessionStore.commitResponse({ data: authenticated, error: null })
  assert.equal(convexConsumer.getSnapshot().isPending, false)
  assert.deepEqual(convexConsumer.getSnapshot().data, authenticated)
  assert.equal(stableConsumer.getSnapshot().data, convexConsumer.getSnapshot().data)

  sessionStore.beginPending()
  assert.equal(convexConsumer.getSnapshot().isPending, true)
  sessionStore.releasePending()
  assert.equal(convexConsumer.getSnapshot().isPending, false)
  assert.deepEqual(convexConsumer.getSnapshot().data, authenticated)

  const refreshed = {
    session: { id: 'session-refreshed', token: 'desktop-token-2' },
    user: { id: 'user-nightly' }
  }
  const pendingRefetch = convexConsumer.refetch()
  assert.equal(convexConsumer.getSnapshot().isRefetching, true)
  refetchGate.resolve({ data: refreshed, error: null })
  await pendingRefetch
  assert.deepEqual(convexConsumer.getSnapshot().data, refreshed)
  assert.equal(convexConsumer.getSnapshot().isRefetching, false)

  sessionStore.reset()
  assert.equal(convexConsumer.getSnapshot().data, null)
  assert.equal(convexConsumer.getSnapshot().isPending, false)

  stopConvexListen()
  stopStableListen()
  convexConsumer.stop()
  stableConsumer.stop()
})

void test('auth query store drops null organization items and degrades malformed session payloads to error state', async () => {
  const orgsStore = createAuthQueryStore(
    'listOrganizations',
    async () => ({
      data: [null, { id: 'org-1', slug: 'alpha', name: 'Alpha' }, { slug: 'broken' }],
      error: null
    }),
    {
      decode: (raw) => decodeBetterAuthOrganizations('test.listOrganizations', raw)
    }
  )
  await orgsStore.refetch()
  assert.equal(orgsStore.atom.get().error, null)
  assert.deepEqual(orgsStore.atom.get().data, [{ id: 'org-1', slug: 'alpha', name: 'Alpha' }])

  const malformedSessionStore = createAuthQueryStore(
    'getSession',
    async () => ({ data: { user: { id: '' } }, error: null }),
    {
      decode: (raw) => decodeBetterAuthSession('test.getSession', raw)
    }
  )
  await malformedSessionStore.refetch()
  assert.equal(malformedSessionStore.atom.get().data, null)
  assert.ok(malformedSessionStore.atom.get().error instanceof BoundaryDecodeError)
})

void test('auth query store stays pending across null-data refetches and pending resets without flashing idle', async () => {
  const firstFetch = deferred()
  const postLoginFetch = deferred()
  const retryFetch = deferred()
  const backgroundFetch = deferred()
  const responses = [firstFetch, postLoginFetch, retryFetch, backgroundFetch]
  let attempt = 0
  const observed = []

  const orgsStore = createAuthQueryStore(
    'listOrganizations',
    async () => await responses[attempt++].promise,
    {
      decode: (raw) => decodeBetterAuthOrganizations('test.listOrganizations', raw)
    }
  )
  const stopListen = orgsStore.atom.listen((snapshot) => {
    observed.push({
      data: snapshot.data,
      isPending: snapshot.isPending,
      isRefetching: snapshot.isRefetching,
      error: snapshot.error
    })
  })

  // Stale pre-login request is superseded by a pending reset + fresh refetch after login.
  orgsStore.reset(null, { pending: true })
  assert.equal(orgsStore.atom.get().data, null)
  assert.equal(orgsStore.atom.get().isPending, true)
  assert.equal(orgsStore.atom.get().isRefetching, false)

  const postLoginRun = orgsStore.refetch()
  assert.equal(orgsStore.atom.get().data, null)
  assert.equal(orgsStore.atom.get().isPending, true)
  assert.equal(orgsStore.atom.get().isRefetching, true)

  // Late response from the pre-reset request must be ignored.
  firstFetch.resolve({ data: null, error: { status: 401, message: 'Unauthorized' } })
  await Promise.resolve()
  assert.equal(orgsStore.atom.get().isPending, true)
  assert.equal(orgsStore.atom.get().error, null)

  // A failed post-login fetch settles with error; retrying with null data must re-enter isPending.
  postLoginFetch.resolve({ data: null, error: { status: 503, message: 'Unavailable' } })
  await postLoginRun
  assert.equal(orgsStore.atom.get().isPending, false)
  assert.deepEqual(orgsStore.atom.get().error, { status: 503, message: 'Unavailable' })

  const retryRun = orgsStore.refetch()
  assert.equal(orgsStore.atom.get().data, null)
  assert.equal(orgsStore.atom.get().isPending, true)
  assert.equal(orgsStore.atom.get().isRefetching, true)
  assert.equal(orgsStore.atom.get().error, null)

  retryFetch.resolve({
    data: [{ id: 'org-1', slug: 'alpha', name: 'Alpha' }],
    error: null
  })
  await retryRun
  assert.equal(orgsStore.atom.get().isPending, false)
  assert.equal(orgsStore.atom.get().isRefetching, false)
  assert.deepEqual(orgsStore.atom.get().data, [{ id: 'org-1', slug: 'alpha', name: 'Alpha' }])

  // Once data exists, a background refetch keeps isPending false while signaling isRefetching.
  const backgroundRun = orgsStore.refetch()
  assert.equal(orgsStore.atom.get().isPending, false)
  assert.equal(orgsStore.atom.get().isRefetching, true)
  assert.deepEqual(orgsStore.atom.get().data, [{ id: 'org-1', slug: 'alpha', name: 'Alpha' }])

  backgroundFetch.resolve({
    data: [{ id: 'org-1', slug: 'alpha', name: 'Alpha' }],
    error: null
  })
  await backgroundRun
  assert.equal(orgsStore.atom.get().isPending, false)
  assert.equal(orgsStore.atom.get().isRefetching, false)
  assert.equal(
    observed.some(
      (entry) =>
        entry.data === null &&
        entry.isPending === false &&
        entry.isRefetching === true &&
        entry.error === null
    ),
    false
  )

  stopListen()
})

void test('selftest stdin callback bridge stays unpackaged-cloud-only and completes PKCE login without leaking tokens', async (t) => {
  assert.equal(
    isSelftestAuthCallbackStdinEnabled({
      isPackaged: true,
      localPlatform: false,
      env: { LODY_E2E: '1', LODY_SELFTEST_AUTH_CALLBACK_STDIN: '1' }
    }),
    false
  )
  assert.equal(
    isSelftestAuthCallbackStdinEnabled({
      isPackaged: false,
      localPlatform: true,
      env: { LODY_E2E: '1', LODY_SELFTEST_AUTH_CALLBACK_STDIN: '1' }
    }),
    false
  )
  assert.equal(
    isSelftestAuthCallbackStdinEnabled({
      isPackaged: false,
      localPlatform: false,
      env: { LODY_E2E: '1' }
    }),
    false
  )
  assert.equal(
    isSelftestAuthCallbackStdinEnabled({
      isPackaged: false,
      localPlatform: false,
      env: { LODY_E2E: '1', LODY_SELFTEST_AUTH_CALLBACK_STDIN: '1' }
    }),
    true
  )

  const input = new PassThrough()
  const lines = []
  let focused = 0
  const focusedDone = deferred()
  let bridge = null
  let nextLineSignal = null
  const waitForOutput = () => {
    const signal = deferred()
    nextLineSignal = signal
    return signal.promise
  }
  const { login, callback } = harness(t, {
    publish: (state) => {
      bridge?.onLoginState(state)
    }
  })
  bridge = attachSelftestAuthCallbackStdin({
    protocols: ['ai.lody.stable', 'lody'],
    getPhase: () => login.getState().phase,
    complete: (token) => login.complete(token),
    focusWindow: () => {
      focused += 1
      focusedDone.resolve()
    },
    input,
    output: {
      write(chunk) {
        const text = String(chunk)
        lines.push(text)
        const pending = nextLineSignal
        if (pending) {
          nextLineSignal = null
          pending.resolve(text)
        }
        return true
      }
    }
  })
  t.after(() => bridge.dispose())

  // Reject invalid lines and idle callbacks without echoing secret payloads.
  const secretToken = 'secret-never-echo-token'
  const ignoredLine = waitForOutput()
  input.write(`https://evil.example/auth/callback#token=${secretToken}\n`)
  assert.match(await ignoredLine, /Ignored input/)

  const idleLine = waitForOutput()
  input.write(`ai.lody.stable://auth/callback#token=${secretToken}\n`)
  assert.match(await idleLine, /No browser sign-in is waiting/)
  assert.equal(login.getState().phase, 'idle')
  assert.equal(lines.join('').includes(secretToken), false)

  // Start PKCE login, paste stale-state link first, then paste matching quoted link.
  const waitingLine = waitForOutput()
  await login.start()
  assert.match(await waitingLine, /Browser sign-in waiting/)

  const staleToken = Buffer.from(
    JSON.stringify({ identifier: 'stale-code', state: 'wrong-state' })
  ).toString('base64url')
  const staleReceived = waitForOutput()
  input.write(`ai.lody.stable://auth/callback#token=${staleToken}\n`)
  assert.match(await staleReceived, /Received browser sign-in callback/)
  const staleRejected = waitForOutput()
  assert.match(await staleRejected, /did not match the active sign-in attempt/)
  assert.equal(login.getState().phase, 'waiting')
  assert.equal(lines.join('').includes(staleToken), false)

  const validToken = callback()
  input.write(`  "ai.lody.stable://auth/callback#token=${validToken}"  \n`)
  await focusedDone.promise
  assert.equal(login.getState().phase, 'authenticated')
  assert.equal(login.getState().session, session)
  assert.equal(focused, 1)
  assert.equal(lines.join('').includes(validToken), false)
  assert.match(lines.join(''), /Browser sign-in succeeded/)
})

void test('manual login callback submission accepts double-slash and single-slash URLs and validates PKCE state', async () => {
  const protocols = ['ai.lody.nightly', 'ai.lody.stable', 'lody']
  assert.equal(
    parseManualLoginCallbackUrl('ai.lody.nightly://auth/callback#token=tok1', protocols),
    'tok1'
  )
  assert.equal(
    parseManualLoginCallbackUrl('ai.lody.nightly:/auth/callback#token=tok2', protocols),
    'tok2'
  )
  assert.equal(
    parseManualLoginCallbackUrl('  "lody:/auth/callback#token=tok3"  ', protocols),
    'tok3'
  )
  assert.equal(
    parseManualLoginCallbackUrl('https://evil.test/auth/callback#token=tok4', protocols),
    null
  )
  assert.equal(parseManualLoginCallbackUrl('lody://auth/callback?x=1#token=tok5', protocols), null)
  assert.equal(parseManualLoginCallbackUrl('lody://auth/callback#token=', protocols), null)

  let pendingQuery = null
  const session = { session: { token: 'manual-sess' }, user: { id: 'u-manual' } }
  const login = new DesktopLogin({
    channel: 'nightly',
    openBrowser: async (query) => {
      pendingQuery = query
    },
    exchange: async () => session,
    publish: () => {},
    authenticated: () => {}
  })

  let focused = 0
  const submit = (rawUrl) =>
    submitManualLoginCallbackUrl({
      rawUrl,
      protocols,
      getPhase: () => login.getState().phase,
      complete: (token) => login.complete(token),
      focusWindow: () => {
        focused += 1
      }
    })

  assert.deepEqual(await submit('not a url'), { ok: false, error: 'invalid_url' })
  assert.deepEqual(await submit('ai.lody.nightly://auth/callback#token=tok1'), {
    ok: false,
    error: 'not_waiting'
  })

  await login.start()
  const wrongStateToken = Buffer.from(
    JSON.stringify({ identifier: 'id-1', state: 'wrong-state' })
  ).toString('base64url')
  assert.deepEqual(await submit(`ai.lody.nightly:/auth/callback#token=${wrongStateToken}`), {
    ok: false,
    error: 'state_mismatch'
  })
  assert.equal(login.getState().phase, 'waiting')

  const validToken = Buffer.from(
    JSON.stringify({ identifier: 'id-2', state: pendingQuery.state })
  ).toString('base64url')
  assert.deepEqual(await submit(`"ai.lody.nightly:/auth/callback#token=${validToken}"`), {
    ok: true
  })
  assert.equal(login.getState().phase, 'authenticated')
  assert.equal(login.getState().session, session)
  assert.equal(focused, 1)
})
