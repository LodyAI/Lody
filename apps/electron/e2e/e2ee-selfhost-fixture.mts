import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { copyFile, mkdir, readdir, readFile } from 'node:fs/promises'
import { request, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import type { ElectronApplication, Page } from '../../../e2e/node_modules/@playwright/test'
import '../scripts/node-test-ts-resolve.mjs'

const require = createRequire(import.meta.url)
const { _electron, expect } =
  require('../../../e2e/node_modules/@playwright/test') as typeof import('../../../e2e/node_modules/@playwright/test')
const electronDir = resolve(import.meta.dirname, '..')
const executablePath = require('electron') as string
const harness = () => import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
export function buildDesktop() {
  execFileSync('pnpm', ['run', 'build:e2e'], {
    cwd: electronDir,
    env: { ...process.env, VITE_LODY_PLATFORM: 'cloud' },
    stdio: 'inherit'
  })
}

export async function createDesktop() {
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const {
    createIsolatedE2eeSandbox,
    seedCliAccount,
    allocateE2eeHostEndpoint,
    readDaemonInfo,
    runCommand,
    assertProcessGone,
    scanDirectoryForCanaries,
    repoRoot
  } = await harness()
  const binary = process.env.LODY_RUST_CLI_BIN ?? join(repoRoot, 'apps/cli-rs/target/debug/lody')
  const scripted = process.env.LODY_SCRIPTED_ACP_BIN ?? join(dirname(binary), 'lody-scripted-acp')
  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: false,
    seedE2ee: false
  })
  const {
    convexUrl: url,
    testAccount: { email, password, userId }
  } = server.readyInfo
  const box = createIsolatedE2eeSandbox()
  box.own(server.close)
  const profile = join(box.root, 'profile')
  const canaries: Record<string, string> = {}
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const plaintextAttachmentHits: string[] = []
  const transfers = { uploads: 0, downloads: 0 }
  const requests = channel('http.server.request.start')
  const observe = (event: unknown) => {
    const { request, response } = event as { request: IncomingMessage; response: ServerResponse }
    if (request.socket.localPort !== Number(new URL(url).port)) return
    // The mobile gateway knows capacitor://localhost. Electron net.fetch and the
    // built file renderer instead send an opaque origin. Extend only this test server.
    if (request.headers.origin === 'null' || request.headers.origin === 'file://') {
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin)
      response.setHeader('Access-Control-Allow-Credentials', 'true')
      response.setHeader(
        'Access-Control-Allow-Methods',
        'GET, POST, PUT, HEAD, PATCH, DELETE, OPTIONS'
      )
      response.setHeader(
        'Access-Control-Allow-Headers',
        request.headers['access-control-request-headers'] ?? 'Content-Type'
      )
      response.setHeader(
        'Access-Control-Expose-Headers',
        'Set-Better-Auth-Cookie, Stream-Next-Offset, Stream-Up-To-Date, Stream-End-Offset, Stream-Server-Time-Ms, Stream-SSE-Data-Encoding'
      )
    }
    const path = new URL(request.url!, url).pathname

    if (/\/session-encrypted-(files|images)\//.test(path)) {
      response.once('finish', () => {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          if (request.method === 'POST' && path.endsWith('/upload')) transfers.uploads++
          if (request.method === 'GET') transfers.downloads++
        }
      })
    }
    if (/\/session-(files|images)\//.test(path) || path.startsWith('/api/attachments'))
      plaintextAttachmentHits.push(path)
  }
  requests.subscribe(observe)
  box.own(async () => {
    requests.unsubscribe(observe)
  })
  let app: ElectronApplication | undefined
  let page: Page
  let env: Record<string, string>
  const engineDir = join(box.dataDir, 'native-repo', 'v1')
  const engine = async () =>
    JSON.parse(await readFile(join(engineDir, 'engine.json'), 'utf8')) as {
      pid: number
      run_id: string
    }
  const daemonPids = new Set<number>()
  let daemonPid: number | undefined
  function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
    return page.evaluate(
      ({ channel, args }) => Reflect.get(window, 'ipc').invoke(channel, ...args),
      { channel, args }
    ) as Promise<T>
  }
  const doctor = async () =>
    JSON.parse(
      await runCommand(
        binary,
        ['doctor', '--daemon', '--json'],
        env,
        repoRoot,
        AbortSignal.timeout(5000)
      )
    )
  async function launch() {
    env = box.env({
      ...(await allocateE2eeHostEndpoint()),
      LODY_E2E_SELFHOST_URL: url,
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_RUST_CLI_BIN: binary,
      LODY_NATIVE_WORKSPACE_META: '1',
      LODY_NATIVE_E2EE: '1',
      LODY_E2EE_DEV_CUSTODY: '1',
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      LODY_ELECTRON_USER_DATA_DIR: profile,
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1'
    })
    app = await _electron.launch({
      executablePath,
      cwd: electronDir,
      env,
      args: [
        join(electronDir, 'out/main/index.js'),
        '--user-data-dir=' + profile,
        '--lang=en-US',
        '--disable-background-networking',
        '--no-proxy-server',
        '--use-mock-keychain',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ]
    })
    const ctx = app.context()
    // The mobile fixture advances its Convex timestamp on a mutation without
    // a Transition. Bridge only that gap, never query results or Streams frames.
    await ctx.routeWebSocket(/\/api\/[^/]+\/sync(?:\?|$)/, (socket) => {
      const upstream = socket.connectToServer()
      let version = { ts: 'AAAAAAAAAAA=', querySet: 0, identity: 0 }
      upstream.onMessage((data) => {
        const frame = JSON.parse(data.toString())
        if (frame.type === 'Transition') version = frame.endVersion
        socket.send(data)
        if (frame.type === 'MutationResponse' && frame.ts && frame.ts !== version.ts) {
          const next = { ...version, ts: frame.ts }
          socket.send(
            JSON.stringify({
              type: 'Transition',
              startVersion: version,
              endVersion: next,
              modifications: []
            })
          )
          version = next
        }
      })
    })
    ctx.on('weberror', (e) => {
      pageErrors.push(e.error().message)
    })
    ctx.on('console', (m) => {
      if (
        m.type() === 'error' &&
        /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(m.text())
      )
        reactErrors.push(m.text())
    })
    page = await app.firstWindow()
    // Install the socket route before the authenticated renderer opens its connection.
    await page.reload()
    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'))
    expect(
      await page.evaluate(
        () => Reflect.get(window, '__LODY_CLOUD_ENDPOINTS__').VITE_CONVEX_DEPLOY_URL
      )
    ).toBe(url)
  }
  async function close() {
    if (!app) return
    const child = app.process()
    const pid = child.pid!
    const run = await readDaemonInfo(box.dataDir).catch(() => null)
    const host = await engine().catch(() => null)
    // A quit event can precede a hung Chromium shutdown. Bound cleanup and
    // fail the journey on any forced exit, including during a cold restart.
    const deadline = setTimeout(() => child.kill('SIGKILL'), 20000)
    try {
      await app.close()
    } finally {
      clearTimeout(deadline)
    }
    app = undefined
    for (const id of new Set([pid, ...daemonPids, run?.pid]))
      if (id) await expect(async () => assertProcessGone(id)).toPass({ timeout: 15000 })
    daemonPids.clear()
    daemonPid = undefined
    // The native host intentionally outlives the last Electron connection for
    // a minute. Ask this sandbox's host to drain before removing its files.
    if (host) {
      const current = await engine().catch(() => null)
      if (current && host.run_id && current.run_id === host.run_id && current.pid === host.pid) {
        try {
          process.kill(host.pid, 'SIGTERM')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      await expect(async () => assertProcessGone(host.pid)).toPass({ timeout: 15000 })
    }
    expect(child.signalCode).toBeNull()
    expect(child.exitCode).toBe(0)
  }
  async function owned() {
    await expect
      .poll(() => invoke('cli.getState'), { timeout: 20000 })
      .toMatchObject({
        phase: 'running',
        runtimeOwnership: 'owned',
        runtime: { supervisor: { pid: app!.process().pid, launchMode: 'electron' } }
      })
    daemonPid = (await readDaemonInfo(box.dataDir)).pid
    daemonPids.add(daemonPid)
    expect(await invoke('cli.getState')).toMatchObject({ runtime: { pid: daemonPid } })
  }
  async function canary(label: string, text = label + '-' + randomUUID()) {
    const res = await fetch(url + '/__audit/canaries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label, text })
    })
    expect(res.status).toBe(201)
    canaries[label] = text
    return text
  }
  async function audit() {
    const res = await fetch(url + '/__audit/violations')
    expect(res.ok).toBe(true)
    const violations = await res.json()
    // The adjacent project and ACP log deliberately contain the canaries.
    // Snapshot all SQLite sidecars while Riverrun still owns its WAL.
    const source = dirname(server.dataDir)
    const riverrunDir = join(box.root, 'audit')
    await mkdir(riverrunDir)
    const files = (await readdir(source)).filter((f) => f.startsWith('riverrun.sqlite'))
    expect(files).toEqual(expect.arrayContaining(['riverrun.sqlite', 'riverrun.sqlite-wal']))
    for (const file of files) await copyFile(join(source, file), join(riverrunDir, file))
    const disk = await scanDirectoryForCanaries(riverrunDir, canaries)
    console.log({
      canaries: Object.keys(canaries).length,
      violations: violations.length,
      disk: disk.length,
      transfers,
      files,
      plaintextAttachmentHits,
      pageErrors,
      reactErrors
    })
    expect.soft(violations).toEqual([])
    expect.soft(disk).toEqual([])
    expect.soft(plaintextAttachmentHits).toEqual([])
    expect.soft(pageErrors).toEqual([])
    expect.soft(reactErrors).toEqual([])
  }
  async function setup() {
    seedCliAccount(box.dataDir, {
      userId,
      email,
      machineId: server.readyInfo.machineId,
      cliToken: server.cliToken
    })
    await launch()
    await owned()
    const login = await invoke<{ data: { user: { id: string }; token: string } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data?.user.id).toBe(userId)
    expect(await invoke('auth.getLoginState')).toMatchObject({
      phase: 'authenticated',
      session: { user: { id: userId } }
    })
    expect(await invoke('e2ee.account')).toMatchObject({ userId })
    const {
      data: { token }
    } = await invoke<{ data: { token: string } }>('auth.convexToken')
    const { genesisHashHex, ...intent } = await invoke<{
      genesisHashHex: string
      requestId: string
    }>('e2ee.prepareCreation', {
      accountId: userId,
      name: 'Desktop Core',
      slug: 'desktop-core',
      requestId: randomUUID()
    })
    const res = await fetch(url + '/api/action', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({
        path: 'e2eeWorkspaces:create',
        args: [{ ...intent, developerMode: true }],
        format: 'json'
      })
    })
    const receipt = await res.json()
    expect(receipt).toMatchObject({
      status: 'success',
      value: { contentMode: 'e2ee', genesisHash: genesisHashHex, cryptoOrgId: genesisHashHex }
    })
    const workspaceId: string = receipt.value.workspaceId
    await invoke('e2ee.recordCreated', {
      workspaceId,
      requestId: intent.requestId,
      genesisHash: genesisHashHex
    })
    await invoke('e2ee.open', workspaceId)
    expect(await invoke('e2ee.contentStreamsToken', workspaceId)).toMatchObject({
      bucketId: 'lody-ec'
    })
    expect(await invoke('nativeWorkspaceMeta.available', { workspaceId })).toBe(true)
    await owned()
    const material = await invoke<{ pairingSessionId: string }>(
      'e2ee.prepareLocalAgent',
      workspaceId
    )
    const paired = await invoke('e2ee.admitLocalAgent', workspaceId, material.pairingSessionId)
    expect(paired).toMatchObject({ admitted: true })
    await expect
      .poll(async () => (await doctor()).e2ee.workspaces, { timeout: 25000 })
      .toContainEqual(expect.objectContaining({ workspaceId, state: 'unlocked' }))
    await invoke('auth.setActive', { organizationId: workspaceId })
    await page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      location.hash = '/desktop-core/sessions'
    })
    await page.reload()
    await owned()
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, '__LODY_E2E_BRIDGE__')?.getState()), {
        timeout: 15000
      })
      .toMatchObject({ workspaceId, runtimeReady: true })
    expect(
      await invoke('nativeWorkspaceMeta.waitForContentRemote', { workspaceId, timeoutMs: 10000 })
    ).toBe(true)
    const writers = await readdir(
      join(engineDir, 'identities', Buffer.from(workspaceId).toString('hex'))
    )
    expect(
      writers.some((name) =>
        Buffer.from(name.split('.')[0], 'hex').toString().startsWith('personal:')
      )
    ).toBe(true)
    await waitForStream(workspaceId + ':meta')
    return workspaceId
  }
  async function configure() {
    const run = await readDaemonInfo(box.dataDir)
    const state = () => page.evaluate(() => Reflect.get(window, '__LODY_E2E_BRIDGE__').getState())
    const { workspaceId, machineId } = await state()
    expect(machineId).toBe(server.readyInfo.machineId)
    await new Promise<void>((resolve, reject) => {
      const req = request(
        {
          socketPath: run.controlSocketPath,
          method: 'POST',
          path: '/project-control',
          headers: {
            'x-lody-local-control': '1',
            'x-lody-local-token': run.token,
            'content-type': 'application/json'
          }
        },
        (res) => {
          let body = ''
          res.on('data', (chunk) => (body += chunk))
          res.on('end', () => {
            if (res.statusCode === 200) resolve()
            else reject(new Error(body))
          })
        }
      )
      req.on('error', reject)
      req.end(
        JSON.stringify({
          type: 'local-project/add',
          machineId,
          rootPath: server.projectDir,
          workspace: workspaceId
        })
      )
    })
    await page.evaluate(
      ({ command, log }) => {
        const bridge = Reflect.get(window, '__LODY_E2E_BRIDGE__')
        return bridge.seedCustomAgent({
          name: 'Desktop Scripted ACP',
          command,
          args: ['--event-log', log]
        })
      },
      { command: scripted, log: server.acpEventLogPath }
    )
    await expect
      .poll(async () => (await state()).localProjects.length, { timeout: 15000 })
      .toBeGreaterThan(0)
    const name = (await state()).localProjects[0].name
    if (await page.getByRole('button', { name: 'Select a project' }).isVisible()) {
      await page.getByRole('button', { name: 'Select a project' }).click()
      await page.getByPlaceholder('Search projects').fill(name)
      await page.getByText(name, { exact: true }).first().click({ timeout: 5000 })
    }
    await expect(page.getByRole('button', { name, exact: true })).toBeVisible()
  }
  async function restart(workspaceId: string) {
    const prev = daemonPid
    await close()
    await launch()
    await owned()
    expect(daemonPid).not.toBe(prev)
    await page.waitForFunction(
      () => Reflect.get(window, '__LODY_E2E_BRIDGE__')?.getState().runtimeReady
    )
    await page.evaluate(() =>
      Reflect.get(window, '__LODY_E2E_BRIDGE__').navigate('/desktop-core/chat')
    )
    await expect
      .poll(async () => (await doctor()).e2ee.workspaces, { timeout: 25000 })
      .toContainEqual(expect.objectContaining({ workspaceId, state: 'unlocked' }))
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, '__LODY_E2E_BRIDGE__')?.getState()), {
        timeout: 25000
      })
      .toMatchObject({ workspaceId, runtimeReady: true })
  }
  async function waitForStream(streamId: string) {
    const stream = server.riverrunOrigin + '/ds/lody-ec/' + encodeURIComponent(streamId)
    await expect
      .poll(
        async () => {
          const res = await fetch(stream + '?offset=-1')
          const bytes = await res.arrayBuffer()
          return res.ok ? bytes.byteLength : 0
        },
        { timeout: 30000, message: streamId }
      )
      .toBeGreaterThan(0)
  }
  async function preview(workspaceId: string, sessionId: string, path: string) {
    const { e2eeRpcRequestStream, e2eeRpcResponseStream } =
      await import('../../../packages/loro-streams-rpc/src/e2ee-resource.ts')
    const { e2eeRpcEnvelope } =
      await import('../../../packages/loro-streams-rpc/src/e2ee-streams.ts')
    const { createLoroStreamsJsonStreamClient } =
      await import('../../../packages/loro-streams-rpc/src/rpc.ts')
    const { token, bucketId, gatewayBaseUrl } = await invoke<{
      token: string
      bucketId: string
      gatewayBaseUrl: string
    }>('e2ee.contentStreamsToken', workspaceId, undefined, true)
    expect(bucketId).toBe('lody-ec')
    expect(new URL(gatewayBaseUrl).origin).toBe(url)
    const { deviceId } = await invoke<{ deviceId: string }>('e2ee.status', workspaceId)
    const machineId = server.readyInfo.machineId
    const input = {
      requestId: randomUUID().replaceAll('-', ''),
      request: {
        workspaceId,
        machineId,
        method: 'code-collab/open-text',
        params: { sessionId, rootId: 'main', path },
        timeoutMs: 15000
      }
    }
    const original = await invoke<{ requestId: string; frameHex: string; frames?: string[] }>(
      'e2ee.prepareFeatureRpc',
      workspaceId,
      input
    )
    expect(original.requestId).toBe(input.requestId)
    const client = createLoroStreamsJsonStreamClient({
      baseUrl: gatewayBaseUrl,
      bucketId,
      getToken: async () => token
    })
    const requests = e2eeRpcRequestStream(workspaceId, machineId)
    // The Rust gateway routes responses to the verified ledger device ID.
    // Electron still checks the signer, request digest and every response page.
    const replies = e2eeRpcResponseStream(workspaceId, deviceId)
    await client.ensureJsonStream(requests, 86400)
    await client.ensureJsonStream(replies, 86400)
    for (const frame of original.frames ?? [original.frameHex])
      await client.appendJson(requests, e2eeRpcEnvelope({ id: input.requestId, frame }))
    const endpoint = new URL('/ds/' + bucketId + '/' + encodeURIComponent(replies), gatewayBaseUrl)
    endpoint.searchParams.set('offset', '-1')
    let response: unknown
    await expect
      .poll(
        async () => {
          const res = await fetch(endpoint, { headers: { authorization: 'Bearer ' + token } })
          if (!res.ok) throw new Error('Encrypted response stream HTTP ' + res.status)
          const text = await res.text()
          if (!text) return false
          for (const item of JSON.parse(text)) {
            const envelope = e2eeRpcEnvelope(item)
            if (envelope.id !== input.requestId) continue
            response = await invoke(
              'e2ee.acceptFeatureRpcResponse',
              workspaceId,
              input,
              envelope.frame
            )
            if (response) return true
          }
          return false
        },
        { timeout: 15000 }
      )
      .toBe(true)
    return response
  }
  return {
    transfers,
    setup,
    configure,
    restart,
    waitForStream,
    preview,
    canary,
    invoke,
    server,
    box,
    get app() {
      return app!
    },
    get page() {
      return page
    },
    async dispose() {
      try {
        await close()
      } finally {
        try {
          await audit()
        } finally {
          await box.close()
        }
      }
    }
  }
}
