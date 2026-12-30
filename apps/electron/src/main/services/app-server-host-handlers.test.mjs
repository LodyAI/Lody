import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AppServerHostControl } from './app-server-host-control.ts'
import {
  NextProjectDialog,
  createDesktopDaemonCredentialStore,
  createHostRequestHandlers,
  revokeDesktopDaemonCredential,
  revokeEphemeralDesktopDaemonCredentials
} from './app-server-host-handlers.ts'
import { listenForDesktopHost } from './app-server-host-peer-test-helpers.mjs'

const scope = { namespace: 'workspace-a', keyId: 'host-kek' }
const plaintextKekB64 = randomBytes(32).toString('base64')

async function profile(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'host-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  return { dataDir, packaged: false, devCustody: true }
}

function keychain() {
  const key = randomBytes(32)
  return {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    async encryptStringAsync(value) {
      const nonce = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()])
    },
    async decryptStringAsync(blob) {
      const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12))
      decipher.setAuthTag(blob.subarray(-16))
      const result =
        decipher.update(blob.subarray(12, -16), undefined, 'utf8') + decipher.final('utf8')
      return { result, shouldReEncrypt: false }
    }
  }
}

void test('packaged custody survives simultaneous first wraps and reopen without replacing a damaged master', async (t) => {
  const options = { ...(await profile(t)), packaged: true, safeStorage: keychain() }
  const seal = createHostRequestHandlers(options)['host/kek-wrap']
  const requests = [scope, { ...scope, namespace: 'workspace-b' }]
  const results = await Promise.all(requests.map((p) => seal({ ...p, plaintextKekB64 })))
  const open = createHostRequestHandlers(options)['host/kek-unwrap']
  for (const [i, request] of requests.entries()) {
    assert.deepEqual(await open(request), { plaintextKekB64 })
    assert.deepEqual(await open({ ...request, ...results[i] }), { plaintextKekB64 })
  }
  const path = join(options.dataDir, 'desktop-host-v1', 'master.safe-storage')
  await writeFile(path, 'corrupt')
  await assert.rejects(open(scope), /unavailable/)
  await assert.rejects(seal({ ...scope, plaintextKekB64 }), /unavailable/)
  assert.equal(await readFile(path, 'utf8'), 'corrupt')
})

void test('packaged custody refuses dev mode even when the keychain becomes unavailable', async (t) => {
  const options = { ...(await profile(t)), packaged: true, safeStorage: keychain() }
  const handlers = createHostRequestHandlers(options)
  const request = { ...scope, plaintextKekB64 }
  const sealed = await handlers['host/kek-wrap'](request)
  options.safeStorage.isEncryptionAvailable = () => false
  await assert.rejects(handlers['host/kek-wrap'](request), /unavailable/)
  await assert.rejects(handlers['host/kek-unwrap']({ ...scope, ...sealed }), /unavailable/)
})

void test(
  'reverse RPC uses Rust DTOs, authenticates scope and rejects malformed or tampered input over UDS',
  { timeout: 10000 },
  async (t) => {
    const options = await profile(t)
    const peer = await listenForDesktopHost(options.dataDir)
    t.after(() => peer.close())
    let identity = { userId: 'account', generation: 1 }
    let token = randomBytes(32).toString('hex')
    const host = new AppServerHostControl({
      endpoint: peer.endpoint,
      hostSecret: 'test-secret',
      requestHandlers: createHostRequestHandlers({
        ...options,
        authService: {
          getCachedSessionIdentity: () => identity,
          getSessionToken: async () => token
        }
      })
    })
    t.after(() => host.close())
    await host.connect()
    const call = peer.request
    const missing = await call('host/kek-unwrap', scope)
    assert.equal(missing.error.data.code, 'not_found')
    const { result } = await call('host/kek-wrap', { ...scope, plaintextKekB64 })
    assert.deepEqual(Object.keys(result).sort(), ['keyId', 'wrappedKekB64'])
    assert.equal(result.keyId, scope.keyId)
    const { wrappedKekB64 } = result
    const blob = Buffer.from(wrappedKekB64, 'base64')
    assert.equal(blob.toString('base64'), wrappedKekB64)
    const request = { ...scope, wrappedKekB64 }
    assert.deepEqual((await call('host/kek-unwrap', request)).result, { plaintextKekB64 })
    const reopen = createHostRequestHandlers(options)['host/kek-unwrap']
    assert.deepEqual(await reopen(scope), { plaintextKekB64 })
    await assert.rejects(createHostRequestHandlers(await profile(t))['host/kek-unwrap'](request))
    blob[15] ^= 1
    for (const mutation of [
      { namespace: 'workspace-b' },
      { keyId: 'other' },
      { wrappedKekB64: blob.toString('base64') },
      { wrappedKekB64: '!' + wrappedKekB64.slice(1) },
      { aadB64: 'AAAA' }
    ]) {
      const response = await call('host/kek-unwrap', { ...request, ...mutation })
      assert.ok(response.error)
      assert.equal(response.result, undefined)
      assert.equal(response.error.data?.code, undefined)
    }
    const query = { serverId: 'lody-cloud', forceRefresh: false }
    assert.deepEqual((await call('host/auth-token', query)).result, { token, userId: 'account' })
    assert.deepEqual((await call('host/auth-token', { serverId: 'foreign' })).result, {})
    identity = { userId: null, generation: 2 }
    token = null
    assert.deepEqual((await call('host/auth-token', query)).result, {})
    assert.equal((await call('host/passkey-assert', {})).error.code, -32005)
    assert.equal((await call('host/unknown-method', {})).error.code, -32601)
  }
)

void test('a session change during bearer resolution cannot release the prior token', async (t) => {
  let generation = 1
  const resolve = createHostRequestHandlers({
    ...(await profile(t)),
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'account', generation }),
      getSessionToken: async () => {
        generation++
        return 'stale'
      }
    }
  })['host/auth-token']
  assert.deepEqual(await resolve({ serverId: 'lody-cloud', forceRefresh: true }), {})
})

void test('P0 & P1-5: host/auth-token binds targetOrigin, reuses safeStorage-sealed cli_api_key per user+server, and revokes on logout', async (t) => {
  const base = await profile(t)
  const calls = []
  let nextKeyNum = 1
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    calls.push({ url: String(url), method: init?.method, auth: init?.headers?.Authorization, body })
    if (String(url).endsWith('/api/cli/api-key/create')) {
      const n = nextKeyNum++
      return new Response(
        JSON.stringify({ apiKey: `lody_cli_key_${n}`, apiKeyId: `key-id-${n}` }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (String(url).endsWith('/api/cli/api-key/revoke')) {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('not found', { status: 404 })
  }

  let identity = { userId: 'user-a', generation: 1 }
  let sessionToken = 'sess-token-a'
  const options = {
    ...base,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: {
      getCachedSessionIdentity: () => identity,
      getSessionToken: async () => sessionToken
    }
  }
  const handlers = createHostRequestHandlers(options)
  const authToken = handlers['host/auth-token']

  // 1. Mismatched targetOrigin MUST return {} (never leak session token or mint API key)
  assert.deepEqual(
    await authToken({
      serverId: 'lody-cloud',
      targetOrigin: 'https://evil.example',
      credentialKind: 'cli_api_key'
    }),
    {}
  )
  assert.deepEqual(
    await authToken({
      serverId: 'lody-cloud',
      targetOrigin: 'https://evil.example'
    }),
    {}
  )
  // Missing targetOrigin when authSiteOrigin is configured MUST also be refused
  assert.deepEqual(
    await authToken({
      serverId: 'lody-cloud',
      credentialKind: 'cli_api_key'
    }),
    {}
  )
  assert.equal(calls.length, 0)

  // 2. Matching targetOrigin mints ONCE, seals with safeStorage, and reuses across restarts
  const first = await authToken({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(first, { token: 'lody_cli_key_1', userId: 'user-a' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://auth.lody.example/api/cli/api-key/create')

  // Second request (and a brand-new handler instance simulating app/subsystem restart) MUST reuse without minting
  const second = await authToken({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(second, { token: 'lody_cli_key_1', userId: 'user-a' })
  const reopenedHandlers = createHostRequestHandlers(options)
  const third = await reopenedHandlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(third, { token: 'lody_cli_key_1', userId: 'user-a' })
  assert.equal(calls.length, 1)

  // 3. Different user gets its own credential (no cross-account bleed)
  identity = { userId: 'user-b', generation: 2 }
  sessionToken = 'sess-token-b'
  const userB = await reopenedHandlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(userB, { token: 'lody_cli_key_2', userId: 'user-b' })
  assert.equal(calls.length, 2)

  // 4. Logout revokes user-b's key and removes sealed entry
  assert.equal(typeof revokeDesktopDaemonCredential, 'function')
  await revokeDesktopDaemonCredential(options)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].url, 'https://auth.lody.example/api/cli/api-key/revoke')
  assert.deepEqual(calls[2].body, { keyId: 'key-id-2' })

  // Next login for user-b mints a fresh key (not the revoked one)
  const userBAgain = await reopenedHandlers['host/auth-token']({
    serverId: 'lody-cloud',
    targetOrigin: 'https://auth.lody.example',
    credentialKind: 'cli_api_key'
  })
  assert.deepEqual(userBAgain, { token: 'lody_cli_key_3', userId: 'user-b' })
})

void test('Round 2 #2: when safeStorage is unavailable, three restarts within one run mint at most one key and revoke on quit', async (t) => {
  assert.equal(typeof createDesktopDaemonCredentialStore, 'function')
  assert.equal(typeof revokeEphemeralDesktopDaemonCredentials, 'function')

  const dataDir = await mkdtemp(join(tmpdir(), 'lody-no-safestorage-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const calls = []
  let nextKeyNum = 1
  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    calls.push({ url: String(url), body })
    if (String(url).endsWith('/api/cli/api-key/create')) {
      const n = nextKeyNum++
      return new Response(
        JSON.stringify({ apiKey: `lody_cli_mem_${n}`, apiKeyId: `mem-key-${n}` }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (String(url).endsWith('/api/cli/api-key/revoke')) {
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    return new Response('not found', { status: 404 })
  }

  const credentialStore = createDesktopDaemonCredentialStore()
  const baseOptions = {
    dataDir,
    packaged: true,
    devCustody: false,
    safeStorage: {
      isEncryptionAvailable: () => false,
      isAsyncEncryptionAvailable: async () => false,
      encryptStringAsync: async () => {
        throw new Error('keychain unavailable')
      },
      decryptStringAsync: async () => {
        throw new Error('keychain unavailable')
      }
    },
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    credentialStore,
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'user-linux', generation: 1 }),
      getSessionToken: async () => 'sess-linux'
    }
  }

  // Simulate three subsystem restarts in one app run (recreating handlers each time)
  for (let i = 0; i < 3; i += 1) {
    const h = createHostRequestHandlers(baseOptions)['host/auth-token']
    const res = await h({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key',
      forceRefresh: i === 2
    })
    assert.deepEqual(res, { token: 'lody_cli_mem_1', userId: 'user-linux' })
  }
  assert.equal(
    calls.filter((c) => c.url.endsWith('/api/cli/api-key/create')).length,
    1,
    `expected exactly 1 mint across 3 restarts without safeStorage, got ${JSON.stringify(calls)}`
  )

  // App quit revokes the in-memory key best-effort
  await revokeEphemeralDesktopDaemonCredentials(baseOptions)
  assert.deepEqual(
    calls.filter((c) => c.url.endsWith('/api/cli/api-key/revoke')).map((c) => c.body),
    [{ keyId: 'mem-key-1' }]
  )
})

void test('offline launch reuses an existing sealed CLI key via getVerifiedSessionAccountId and mints nothing when absent', async (t) => {
  const base = await profile(t)
  const emptyDir = await mkdtemp(join(tmpdir(), 'lody-offline-empty-'))
  t.after(() => rm(emptyDir, { recursive: true, force: true }))
  const calls = []

  const fakeFetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' })
    if (String(url).endsWith('/api/cli/api-key/create')) {
      return new Response(
        JSON.stringify({ apiKey: 'lody_cli_sealed_offline', apiKeyId: 'kid-offline-1' }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }

  // 1. Online sign-in seals user-a's CLI key on disk.
  const onlineHandler = createHostRequestHandlers({
    ...base,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: {
      getCachedSessionIdentity: () => ({ userId: 'user-a', generation: 1 }),
      getVerifiedSessionAccountId: () => 'user-a',
      getBootstrapSession: async () => ({ token: 'cookie-a', userId: 'user-a' })
    }
  })['host/auth-token']

  assert.deepEqual(
    await onlineHandler({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key'
    }),
    { token: 'lody_cli_sealed_offline', userId: 'user-a' }
  )
  assert.equal(calls.length, 1)

  // 2. Offline cold launch (getBootstrapSession returns userId: null, persisted cookie confirms user-a):
  //    reuses the existing sealed key without calling the network.
  const offlineAuth = {
    getCachedSessionIdentity: () => ({ userId: null, generation: 1 }),
    getVerifiedSessionAccountId: () => 'user-a',
    getBootstrapSession: async () => ({ token: 'cookie-a', userId: null })
  }
  const offlineWithKey = createHostRequestHandlers({
    ...base,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: offlineAuth
  })['host/auth-token']

  assert.deepEqual(
    await offlineWithKey({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key'
    }),
    { token: 'lody_cli_sealed_offline', userId: 'user-a' }
  )
  assert.deepEqual(
    await offlineWithKey({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key',
      forceRefresh: true
    }),
    {}
  )

  // 3. A recent session cache hit cannot authorize minting a missing CLI key offline.
  const offlineNoKey = createHostRequestHandlers({
    ...base,
    dataDir: emptyDir,
    authSiteOrigin: 'https://auth.lody.example',
    controlApiOrigin: 'https://convex.lody.example',
    fetchFn: fakeFetch,
    authService: {
      ...offlineAuth,
      getCachedBootstrapSession: () => ({ token: 'cookie-a', userId: 'user-a' })
    }
  })['host/auth-token']

  assert.deepEqual(
    await offlineNoKey({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      credentialKind: 'cli_api_key'
    }),
    {}
  )
  assert.equal(
    calls.length,
    1,
    `offline launch must not mint or revoke, got ${JSON.stringify(calls)}`
  )
})

void test('DesktopHost grants one folder registration only to the original window', async (t) => {
  const options = await profile(t)
  const method = 'host/take-project-directory'
  const connectionId = 'pipe-window-a'
  const path = await mkdtemp(join(options.dataDir, 'project-'))
  let now = 0
  const nextProjectDialog = new NextProjectDialog(() => now)
  const pick = async () => ({ canceled: false, filePaths: [path] })
  let live = true
  const choose = () => nextProjectDialog.choose(connectionId, () => live, pick)
  assert.equal(createHostRequestHandlers(options)[method], undefined)
  assert.equal(
    createHostRequestHandlers({ ...options, packaged: true, nextProjectDialog })[method],
    undefined
  )
  const peer = await listenForDesktopHost(options.dataDir)
  t.after(() => peer.close())
  const host = new AppServerHostControl({
    endpoint: peer.endpoint,
    hostSecret: 'test-secret',
    requestHandlers: createHostRequestHandlers({ ...options, nextProjectDialog })
  })
  t.after(() => host.close())
  await host.connect()
  const ticket = await choose()
  assert.match(ticket, /^[a-f0-9]{64}$/u)
  const request = { connectionId, ticket }
  for (const forged of [
    { ...request, directory: path },
    { ...request, connectionId: 'pipe-window-b' },
    { ...request, ticket: path }
  ]) {
    const reply = await peer.request(method, forged)
    assert.ok(reply.error)
    assert.ok(!JSON.stringify(reply).includes(path))
  }
  const replies = await Promise.all([peer.request(method, request), peer.request(method, request)])
  assert.deepEqual(
    replies.filter((r) => r.result).map((r) => r.result),
    [{ directory: await realpath(path) }]
  )
  assert.ok((await peer.request(method, request)).error)
  const expired = await choose()
  now += 30_000
  assert.ok((await peer.request(method, { connectionId, ticket: expired })).error)
  const stale = await choose()
  live = false
  assert.ok((await peer.request(method, { connectionId, ticket: stale })).error)
  live = true
  assert.ok((await peer.request(method, { connectionId, ticket: stale })).error)
  const moved = await choose()
  await rename(path, path + '-old')
  await mkdir(path)
  assert.ok((await peer.request(method, { connectionId, ticket: moved })).error)
})

void test('a canceled or superseded folder picker cannot authorize a later add', async (t) => {
  const { dataDir } = await profile(t)
  const dialog = new NextProjectDialog()
  const selection = { canceled: false, filePaths: [dataDir] }
  const ticket = await dialog.choose(
    'a',
    () => true,
    async () => selection
  )
  assert.equal(
    await dialog.choose(
      'a',
      () => true,
      async () => ({ ...selection, canceled: true })
    ),
    null
  )
  assert.equal(await dialog.take('a', ticket), null)
  let live = true
  const pending = Promise.withResolvers()
  const open = dialog.choose(
    'a',
    () => live,
    () => pending.promise
  )
  await assert.rejects(
    dialog.choose(
      'a',
      () => true,
      async () => selection
    ),
    /project_selection_unavailable/
  )
  live = false
  pending.resolve(selection)
  await assert.rejects(open, /project_selection_unavailable/)
  for (const filePaths of [[dataDir, dataDir], [], ['relative']]) {
    await assert.rejects(
      dialog.choose(
        'a',
        () => true,
        async () => ({ canceled: false, filePaths })
      ),
      /project_selection_unavailable/
    )
  }
})

void test('DesktopHost handlers: host/recovery-file-dialog and host/passkey-assert bridge native dialog and passkey port without leaking secret files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-host-recovery-'))
  try {
    const prfRaw = new Uint8Array(32).fill(0x42)
    let registerCalls = 0
    let cancelNext = false
    const handlers = createHostRequestHandlers({
      dataDir: dir,
      safeStorage: {
        isEncryptionAvailable: () => false,
        isAsyncEncryptionAvailable: async () => false,
        getSelectedStorageBackend: () => 'basic_text',
        encryptStringAsync: async () => Buffer.alloc(0),
        decryptStringAsync: async () => ({ result: '' })
      },
      packaged: false,
      devCustody: true,
      defaultPasskeyLabel: () => 'Mac · macOS 15.0',
      recoveryFileDialog: {
        showSaveDialog: async (opts) => {
          assert.equal(opts.defaultPath, 'lody-recovery.lodyrecovery')
          return { canceled: false, filePath: join(dir, 'saved.lodyrecovery') }
        },
        showOpenDialog: async () => ({
          canceled: false,
          filePaths: [join(dir, 'saved.lodyrecovery')]
        })
      },
      passkeyPort: {
        available: async () => true,
        register: async (req) => {
          registerCalls += 1
          assert.equal(req.rpId, 'lody.ai')
          if (cancelNext) {
            cancelNext = false
            const err = new Error('cancelled')
            err.code = 'e2ee_passkey_cancelled'
            throw err
          }
          return { credentialId: Buffer.from([1, 2, 3, 4]).toString('base64url'), prfEnabled: true }
        },
        authenticate: async (req) => {
          assert.equal(req.rpId, 'lody.ai')
          return {
            credentialId: Buffer.from([1, 2, 3, 4]).toString('base64url'),
            userHandle: new Uint8Array(32).fill(0xaa),
            userVerified: true,
            prfFirst: prfRaw
          }
        }
      }
    })

    const saveRes = await handlers['host/recovery-file-dialog']({
      mode: 'save',
      defaultPath: 'lody-recovery.lodyrecovery'
    })
    assert.deepEqual(saveRes, { canceled: false, filePath: join(dir, 'saved.lodyrecovery') })

    const openRes = await handlers['host/recovery-file-dialog']({ mode: 'open' })
    assert.deepEqual(openRes, { canceled: false, filePath: join(dir, 'saved.lodyrecovery') })

    const availRes = await handlers['host/passkey-assert']({ mode: 'available' })
    assert.equal(availRes.available, true)
    assert.equal(availRes.defaultLabel, 'Mac · macOS 15.0')

    const regRes = await handlers['host/passkey-assert']({
      mode: 'register',
      rpId: 'lody.ai',
      userHandleB64: Buffer.alloc(32, 0xaa).toString('base64'),
      userName: 'Lody recovery vault'
    })
    assert.equal(registerCalls, 1)
    assert.equal(regRes.prfEnabled, true)
    assert.equal(regRes.credentialIdB64, Buffer.from([1, 2, 3, 4]).toString('base64'))

    cancelNext = true
    const cancelRes = await handlers['host/passkey-assert']({
      mode: 'register',
      rpId: 'lody.ai',
      userHandleB64: Buffer.alloc(32, 0xaa).toString('base64')
    })
    assert.equal(cancelRes.cancelled, true)

    const authRes = await handlers['host/passkey-assert']({
      mode: 'authenticate',
      rpId: 'lody.ai',
      allowCredentialIdsB64: [Buffer.from([1, 2, 3, 4]).toString('base64')]
    })
    assert.equal(authRes.userVerified, true)
    assert.equal(authRes.prfEnabled, true)
    assert.equal(authRes.prfOutputB64, Buffer.alloc(32, 0x42).toString('base64'))
    assert.ok(
      prfRaw.every((b) => b === 0),
      'host handler must wipe prfFirst buffer after base64 encoding'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('host/auth-token reuses getCachedBootstrapSession when available and bypasses on forceRefresh or cache miss', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lody-host-auth-cache-'))
  try {
    let liveBootstrapCalls = 0
    let cachedSession = { token: 'cached-session-tok', userId: 'user-1' }
    const handlers = createHostRequestHandlers({
      dataDir: dir,
      packaged: false,
      devCustody: true,
      authSiteOrigin: 'https://auth.lody.example',
      controlApiOrigin: 'https://convex.lody.example',
      authService: {
        getCachedSessionIdentity: () => ({ userId: 'user-1', generation: 1 }),
        getCachedBootstrapSession: () => cachedSession,
        getBootstrapSession: async () => {
          liveBootstrapCalls += 1
          return { token: `live-session-tok-${liveBootstrapCalls}`, userId: 'user-1' }
        }
      }
    })

    // Normal call reuses the verified cached bootstrap session without hitting getBootstrapSession().
    const cachedReply = await handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example'
    })
    assert.deepEqual(cachedReply, { token: 'cached-session-tok', userId: 'user-1' })
    assert.equal(liveBootstrapCalls, 0)

    // forceRefresh bypasses the cache and triggers a live bootstrap lookup.
    const forcedReply = await handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example',
      forceRefresh: true
    })
    assert.deepEqual(forcedReply, { token: 'live-session-tok-1', userId: 'user-1' })
    assert.equal(liveBootstrapCalls, 1)

    // Cache miss (null) falls through to getBootstrapSession().
    cachedSession = null
    const missReply = await handlers['host/auth-token']({
      serverId: 'lody-cloud',
      targetOrigin: 'https://auth.lody.example'
    })
    assert.deepEqual(missReply, { token: 'live-session-tok-2', userId: 'user-1' })
    assert.equal(liveBootstrapCalls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

void test('host/next-personal-pairing resolves exact owner connection and returns fixed non-secret error codes', async (t) => {
  const options = { ...(await profile(t)), safeStorage: keychain() }
  const seen = []
  const fakeOwner = { id: 1 }
  const ac = new AbortController()
  const handlers = createHostRequestHandlers({
    ...options,
    nextPersonalPairing: {
      resolveOwner: (connectionId) =>
        connectionId === 'conn-win-1' ? { owner: fakeOwner, signal: ac.signal } : null,
      handler: {
        handle: async (params, owner, signal) => {
          seen.push({ params, owner, signal })
          if (params.attemptId === 'att-secret-err') {
            throw new Error('leaked-pairing-secret-value')
          }
          if (params.attemptId === 'att-scan-unavail') {
            throw new Error('pairing_scan_unavailable')
          }
          return { attemptId: params.attemptId, action: 'shown' }
        }
      }
    }
  })
  const handler = handlers['host/next-personal-pairing']
  assert.ok(handler)

  await assert.rejects(() => handler({ connectionId: 'conn-unknown', attemptId: 'a1' }), /Invalid/)
  const ok = await handler({ connectionId: 'conn-win-1', attemptId: 'att-ok' })
  assert.deepEqual(ok, { attemptId: 'att-ok', action: 'shown' })
  assert.equal(seen[0].owner, fakeOwner)
  assert.equal(seen[0].signal, ac.signal)

  await assert.rejects(
    () => handler({ connectionId: 'conn-win-1', attemptId: 'att-scan-unavail' }),
    (err) => err.message === 'pairing_scan_unavailable'
  )
  await assert.rejects(
    () => handler({ connectionId: 'conn-win-1', attemptId: 'att-secret-err' }),
    (err) => err.message === 'pairing_unavailable' && !err.message.includes('secret')
  )
})
