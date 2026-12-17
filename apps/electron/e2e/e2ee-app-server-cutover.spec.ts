import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { mkdir, mkdtemp, writeFile, readFile, stat, readdir, copyFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { test, expect } from '../../../e2e/node_modules/@playwright/test'
import type { AppServerBridgeStatus } from '../src/main/services/app-server-runtime'

const fixture = () => import('./e2ee-selfhost-fixture.mts')
const harness = () => import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
const binary =
  process.env.LODY_APP_SERVER_BIN ?? resolve(__dirname, '../../cli-rs/target/debug/lody-app-server')
test.setTimeout(120000)
test.beforeAll(async () => {
  test.setTimeout(600000)
  ;(await fixture()).buildDesktop()
})

test('Step 3 spawns a profile server and authenticates both bridge roles', async () => {
  const { assertProcessGone } = await harness()
  const d = await (await fixture()).createDesktop({ binary, modules: 'step3' })
  const pids = new Set<number>()
  try {
    const { serverId } = await profile(d, d.box.dataDir)
    await d.launch()
    const status = () => d.invoke<AppServerBridgeStatus>('app.getAppServerBridgeStatus')
    await expect.poll(status, { timeout: 25000 }).toMatchObject({
      cutoverEnabled: true,
      active: true,
      bridgeReady: true,
      hostControlActive: true,
      ownership: 'spawned',
      serverInstanceId: expect.stringMatching(/\S/),
      modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: true }
    })

    const run = join(d.box.dataDir, 'run')
    const metadata = JSON.parse(await readFile(join(run, 'app-server.json'), 'utf8'))
    const pid: number = metadata.pid
    expect(pid).toBeGreaterThan(0)
    pids.add(pid)
    const socket = join(run, 'app-server.sock')
    expect(metadata.endpoint).toBe('unix://' + socket)
    expect((await stat(socket)).isSocket()).toBe(true)
    expect(
      execFileSync('lsof', ['-nP', '-a', '-p', String(pid), '-U', '-Fn'], { encoding: 'utf8' })
    ).toContain(socket)
    expect(await d.invoke('cli.restart')).toMatchObject({ ok: true })
    await expect.poll(status).toMatchObject({ daemonPid: pid })
    await d.app.evaluate(() => {
      const starts: number[] = []
      Reflect.set(globalThis, '__standaloneStarts', starts)
      process
        .getBuiltinModule('node:diagnostics_channel')
        .channel('child_process')
        .subscribe((event) => {
          const child = (event as { process: import('node:child_process').ChildProcess }).process
          child.once('spawn', () => {
            if (child.spawnfile === process.env.LODY_RUST_CLI_BIN && child.spawnargs[1] === 'start')
              starts.push(child.pid!)
          })
        })
    })
    const { email, password, userId } = d.server.readyInfo.testAccount
    expect(
      await d.invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    ).toMatchObject({ data: { user: { id: userId } } })
    expect(await d.invoke('e2ee.account')).toMatchObject({ userId })
    const { genesisHashHex, ...intent } = await d.invoke<{
      genesisHashHex: string
      requestId: string
    }>('e2ee.prepareCreation', {
      accountId: userId,
      name: 'Step 3',
      slug: 'step-3',
      requestId: randomUUID()
    })
    const {
      data: { token }
    } = await d.invoke<{ data: { token: string } }>('auth.convexToken')
    const response = await fetch(d.server.readyInfo.convexUrl + '/api/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({
        path: 'e2eeWorkspaces:create',
        args: [{ ...intent, developerMode: true }],
        format: 'json'
      })
    })
    const receipt = await response.json()
    expect(receipt).toMatchObject({
      status: 'success',
      value: { contentMode: 'e2ee', genesisHash: genesisHashHex }
    })
    const workspaceId: string = receipt.value.workspaceId
    await d.invoke('e2ee.recordCreated', {
      workspaceId,
      requestId: intent.requestId,
      genesisHash: genesisHashHex
    })
    await d.invoke('e2ee.open', workspaceId)
    expect(await d.invoke('e2ee.contentStreamsToken', workspaceId)).toMatchObject({
      bucketId: 'lody-ec'
    })
    const cli = await d.invoke<{ runtime?: { pid?: number }; phase: string }>('cli.getState')
    if (cli.runtime?.pid) pids.add(cli.runtime.pid)
    expect(cli.phase).toBe('stopped')
    expect(cli.runtime?.pid).toBeUndefined()
    const state = await inspectRuntimeOnFinalPort(d, workspaceId, genesisHashHex)
    expect(state.auth).toMatchObject({ serverId, authenticated: true })
    expect(await status()).toMatchObject({ hostControlActive: true, daemonPid: pid })
    const starts: number[] = await d.app.evaluate(() =>
      Reflect.get(globalThis, '__standaloneStarts')
    )
    for (const child of starts) pids.add(child)
    expect(starts).toEqual([])
    console.log('Step 3 public genesis only', {
      phase: state.phase,
      canSealWrites: state.canSealWrites,
      installedEpochs: state.installedEpochs
    })
    expect(state).toMatchObject({
      workspaceId,
      e2eeMode: 'loro_e2ee',
      securityMode: { mode: 'encrypted', genesis_hash: genesisHashHex },
      phase: 'sealing_held',
      installedEpochs: [],
      canSealWrites: false
    })
  } finally {
    try {
      await d.dispose()
    } finally {
      for (const pid of pids)
        await expect(async () => assertProcessGone(pid)).toPass({ timeout: 15000 })
    }
  }
})

test('Step 3 Electron DesktopHost serves KEKs and the current Better Auth session to a UDS test peer', async () => {
  const { createDesktop } = await fixture()
  const { listenForDesktopHost } = await import('../src/main/services/app-server-host-peer.mjs')
  const d = await createDesktop({
    binary,
    modules: 'step3',
    attach: async () => ({ endpoint: peer.endpoint, uiToken: 'test-ui' })
  })
  const peer = await listenForDesktopHost(d.box.root)
  try {
    const run = join(d.box.dataDir, 'run')
    await mkdir(run, { recursive: true, mode: 0o700 })
    await writeFile(join(run, 'app-server.host-secret'), randomBytes(32).toString('hex'), {
      mode: 0o600
    })
    await d.launch()
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ hostControlActive: true, bridgeReady: true, ownership: 'attached' })
    const serverId = selfhostServerId(d.server.readyInfo.convexUrl)
    const bearer = async () => {
      const reply = await peer.request('host/auth-token', { serverId, forceRefresh: true })
      expect(reply.error === undefined).toBe(true)
      return reply.result.token
    }
    expect((await bearer()) === undefined).toBe(true)
    const { email, password } = d.server.readyInfo.testAccount
    const login = await d.invoke<{ data: { token: string } }>('auth.signInWithDevEmailPassword', {
      email,
      password,
      rememberMe: true
    })
    expect(Boolean(login.data.token) && (await bearer()) === login.data.token).toBe(true)
    await d.invoke('auth.signOut')
    expect((await bearer()) === undefined).toBe(true)
    const scope = { namespace: randomUUID(), keyId: 'host-kek' }
    const plaintextKekB64 = randomBytes(32).toString('base64')
    const sealed = await peer.request('host/kek-wrap', { ...scope, plaintextKekB64 })
    expect(sealed.result.keyId).toBe(scope.keyId)
    const { wrappedKekB64 } = sealed.result
    expect(typeof wrappedKekB64).toBe('string')
    const opened = await peer.request('host/kek-unwrap', { ...scope, wrappedKekB64 })
    expect(opened.result?.plaintextKekB64 === plaintextKekB64).toBe(true)
    const wrong = await peer.request('host/kek-unwrap', {
      ...scope,
      namespace: randomUUID(),
      wrappedKekB64
    })
    expect(wrong.error?.code).toBe(-32005)
  } finally {
    try {
      await d.dispose()
    } finally {
      await peer.close()
    }
  }
})

type Desktop = Awaited<ReturnType<typeof import('./e2ee-selfhost-fixture.mts').createDesktop>>
function selfhostServerId(serverOrigin: string) {
  return (
    new URL(serverOrigin).host.replace(/[^a-z0-9]+/g, '-') +
    '-' +
    createHash('sha256').update(serverOrigin).digest('hex').slice(0, 12)
  )
}

async function profile(d: Desktop, dataDir: string) {
  const serverOrigin = d.server.readyInfo.convexUrl
  const res = await fetch(serverOrigin + '/.well-known/lody-configuration')
  expect(res.ok).toBe(true)
  const discovery = await res.json()
  const serverId = selfhostServerId(serverOrigin)
  const scoped = join(dataDir, 'servers', serverId)
  await mkdir(scoped, { recursive: true })
  await writeFile(
    join(dataDir, 'server-profile.json'),
    JSON.stringify({ serverId, serverOrigin, discovery, network: { no_proxy: [] } }),
    { mode: 0o600 }
  )
  await writeFile(join(scoped, 'credentials.json'), JSON.stringify({ token: d.server.cliToken }), {
    mode: 0o600
  })
  return { serverId, serverOrigin, discoveryJson: JSON.stringify(discovery) }
}

test('Step 2 UI attachment coexists with the paired Rust daemon across cold restart', async () => {
  const { createDesktop } = await fixture()
  const { spawnOwned, waitFor, assertProcessGone } = await harness()
  const { AppServerHostControl } = await import('../src/main/services/app-server-host-control.ts')
  const secret = randomBytes(32).toString('hex')
  const d = await createDesktop({
    binary,
    modules: 'step2',
    attach: async () => ({ endpoint, ...(await host.mintUiToken({ ttlMs: 60000 })) })
  })
  const dataDir = join(d.box.root, 'bridge')
  const endpoint = 'unix://' + join(dataDir, 'run', 'app-server.sock')
  const host = new AppServerHostControl({ endpoint, hostSecret: secret })
  try {
    const saved = await profile(d, dataDir)
    const proc = spawnOwned(binary, ['serve', '--data-dir', dataDir, '--host-secret-stdin'], {
      env: { ...d.box.env({ LODY_E2EE_DEV_CUSTODY: '1' }), LODY_DATA_DIR: dataDir },
      stdio: ['pipe', 'ignore', 'inherit']
    })
    d.box.own(async () => {
      try {
        if (proc.child.exitCode === null)
          expect(await host.shutdownServer({ reason: 'user_exit' })).toMatchObject({
            accepted: true,
            shuttingDown: true
          })
        await expect.poll(() => proc.child.exitCode, { timeout: 10000 }).toBe(0)
        expect(await proc.exited).toEqual({ code: 0, signal: null })
      } finally {
        host.close()
        await proc.stop()
        assertProcessGone(proc.pid!)
      }
    })
    proc.child.stdin!.end(secret + '\n')
    await waitFor(
      async () => (await stat(endpoint.slice(7)).catch(() => null))?.isSocket() || undefined
    )
    expect(await host.switchProfile(saved)).toMatchObject({ serverId: saved.serverId })
    const check = async () => {
      const status = await d.invoke<AppServerBridgeStatus>('app.getAppServerBridgeStatus')
      console.log(status)
      expect(status).toMatchObject({
        cutoverEnabled: true,
        active: true,
        bridgeReady: true,
        hostControlActive: false,
        ownership: 'attached',
        modules: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false }
      })
    }
    const prompt = await d.canary('prompt')
    const reply = await d.canary('reply')
    const note = await d.canary('today')
    const workspaceId = await d.setup()
    await check()
    await d.configure()
    const barrier = join(d.box.root, 'release-turn')
    await d.page
      .locator('[data-keyboard-nav="composer"]')
      .fill('[MARK:' + prompt + '] [SCRIPTED:HOLD:' + barrier + ']', { timeout: 15000 })
    await d.page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 10000 })
    await expect(d.page.getByText('Hold started.', { exact: true })).toBeVisible({ timeout: 30000 })
    await writeFile(join(barrier, 'release'), reply)
    await expect(d.page.getByText('Hold released: ' + reply)).toBeVisible({ timeout: 20000 })
    await expect(d.page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
    const events = async () =>
      (await readFile(d.server.acpEventLogPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    await expect
      .poll(events)
      .toContainEqual(
        expect.objectContaining({ event: 'prompt-end', marker: prompt, stop_reason: 'end_turn' })
      )
    const path = new URL(d.page.url()).hash.slice(1)
    const id = path.split('?')[0].split('/').at(-1)!
    await d.waitForStream(workspaceId + ':s:' + id)
    const navigate = async (to: string) =>
      d.page.evaluate((path) => Reflect.get(window, '__LODY_E2E_BRIDGE__').navigate(path), to)
    const today = '/desktop-core/today'
    await navigate(today)
    const section = d.page.locator('[data-today-date]').first()
    await section.locator('[data-today-bullet]').first().locator('..').click({ timeout: 10000 })
    await section.getByRole('textbox').pressSequentially(note, { timeout: 10000 })
    await section.getByRole('textbox').press('Enter')
    expect(await d.invoke('nativeWorkspaceMeta.ownsTodayPages', { workspaceId })).toBe(true)
    await d.waitForStream(
      [
        workspaceId,
        'td',
        d.server.readyInfo.testAccount.userId,
        await section.getAttribute('data-today-date')
      ].join(':')
    )
    await scanAppServerStore(d, dataDir, { prompt, reply, note })
    await d.restart(workspaceId)
    await check()
    await navigate(path)
    for (const text of [prompt, reply])
      await expect(d.page.getByText(text, { exact: false }).first()).toBeVisible({ timeout: 20000 })
    await navigate(today)
    await expect(d.page.getByText(note, { exact: true })).toBeVisible({ timeout: 20000 })
    await d.page.addInitScript(() => {
      window.addEventListener('message', (event) => {
        if (event.source !== window) return
        event.ports[0]?.addEventListener('message', ({ data }) => {
          const ws = data?.result?.reply?.data
          if (data?.type === 'rpc-response' && ws?.workspaceId && 'activeWorkspace' in ws)
            Reflect.set(window, '__cutoverWorkspace', ws.workspaceId)
        })
      })
    })
    await d.page.reload()
    await expect
      .poll(() => d.page.evaluate(() => Reflect.get(window, '__cutoverWorkspace')), {
        timeout: 15000
      })
      .toBe(workspaceId)
    await expect(d.page.getByText(note, { exact: true })).toBeVisible({ timeout: 20000 })
    await scanAppServerStore(d, dataDir, { prompt, reply, note })
  } finally {
    await d.dispose()
  }
})

async function scanAppServerStore(d: Desktop, dataDir: string, canaries: Record<string, string>) {
  const { scanDirectoryForCanaries } = await harness()
  const target = await mkdtemp(join(d.box.root, 'app-server-audit-'))
  const files = (await readdir(dataDir, { recursive: true })).filter((file) =>
    /\.(sqlite3?|db)(-shm|-wal)?$/.test(file)
  )
  expect(files).toContain('e2ee.sqlite3')
  for (const file of files) {
    await mkdir(dirname(join(target, file)), { recursive: true })
    await copyFile(join(dataDir, file), join(target, file))
  }
  const hits = await scanDirectoryForCanaries(target, canaries)
  console.log({ appServerDatabasesAndSidecars: files.length, hits })
  expect(hits).toEqual([])
}

async function inspectRuntimeOnFinalPort(d: Desktop, workspaceId: string, genesisHash: string) {
  return d.page.evaluate(
    ({ workspaceId, genesisHash }) =>
      new Promise<{
        phase: string
        canSealWrites: boolean
        installedEpochs: number[]
        auth: unknown
      }>((resolve, reject) => {
        const nonce = crypto.randomUUID()
        const timeout = setTimeout(() => reject(new Error('Step 3 RPC deadline exceeded')), 10000)
        window.addEventListener('message', function receive(event) {
          if (event.source !== window || event.data !== nonce || !event.ports.length) return
          window.removeEventListener('message', receive)
          const port = event.ports[0]
          let auth: unknown
          const send = (action: string, payload: unknown) =>
            port.postMessage({
              type: 'rpc-request',
              id: action,
              method: 'client/execute',
              params: {
                command:
                  action === 'current_token_status'
                    ? { domain: 'auth', action }
                    : { domain: 'e2ee', action, workspace_id: workspaceId, payload }
              }
            })
          port.onmessage = ({ data }) => {
            if (data.type === 'ready') send('current_token_status', {})
            if (data.type !== 'rpc-response') return
            if (data.error) reject(new Error(data.error.message))
            else if (data.id === 'current_token_status') {
              auth = data.result.reply.data
              return send('pin_security_mode', { mode: 'encrypted', genesis_hash: genesisHash })
            } else if (data.id === 'pin_security_mode') return send('status', {})
            else resolve({ ...data.result.reply.data, auth })
            clearTimeout(timeout)
            port.close()
          }
        })
        Reflect.get(window, 'ipc').acquireBridgePort(nonce)
      }),
    { workspaceId, genesisHash }
  )
}
