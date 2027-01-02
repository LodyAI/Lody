import { createHash, randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { createConnection, createServer, type Socket } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  test,
  expect,
  _electron,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import { closeDesktopApp } from './lib/cloud-fixture.mts'

const electronDir = resolve(__dirname, '..')
const repoRoot = resolve(electronDir, '../..')
const mainEntry = join(electronDir, 'out/main/index.js')
const executablePath = require('electron') as string

const defaultTargetBin = (name: string) =>
  join(repoRoot, 'apps/cli-rs/target/main-desktop-cloud/debug', name)
const appServerBin = process.env.LODY_APP_SERVER_BIN?.trim() || defaultTargetBin('lody-app-server')
const rustCliBin =
  process.env.LODY_PARITY_RUST_BIN?.trim() ||
  process.env.LODY_RUST_CLI_BIN?.trim() ||
  defaultTargetBin('lody')
const scriptedAcpBin =
  process.env.LODY_SCRIPTED_ACP_BIN?.trim() || join(dirname(appServerBin), 'lody-scripted-acp')

const COMPOSER_SELECTOR = '#chat-prompt, [data-keyboard-nav="composer"]'
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug'

const SEED = process.env.LODY_ACCEPTANCE_SEED?.trim() || 'lody-daily-gaps-v1'
const derivedHex = (label: string, len = 8) =>
  createHash('sha256').update(`${SEED}\0${label}`).digest('hex').slice(0, len)

function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

function makeSolidPng(r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.from([0, r & 0xff, g & 0xff, b & 0xff])
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

async function waitForRuntimeReady(p: Page) {
  await p.waitForFunction(
    () =>
      (
        window as unknown as {
          __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
        }
      ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
    undefined,
    { timeout: 45000 }
  )
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to bind ephemeral port')))
        return
      }
      server.close(() => resolvePort(addr.port))
    })
    server.on('error', reject)
  })
}

function createOfflineProxy(upstreamUrl: string) {
  const upstream = new URL(upstreamUrl)
  const upstreamPort = Number(upstream.port)
  const sockets = new Set<Socket>()
  let offline = false

  const server = createHttpServer((req, res) => {
    if (offline) {
      res.destroy()
      return
    }
    const proxyReq = httpRequest(
      {
        hostname: upstream.hostname,
        port: upstreamPort,
        path: req.url,
        method: req.method,
        headers: req.headers
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers)
        proxyRes.pipe(res)
      }
    )
    proxyReq.on('error', () => res.destroy())
    req.pipe(proxyReq)
  })
  server.on('upgrade', (req, clientSocket: Socket, head) => {
    if (offline) {
      clientSocket.destroy()
      return
    }
    sockets.add(clientSocket)
    clientSocket.once('close', () => sockets.delete(clientSocket))
    const upstreamSocket = createConnection({ host: upstream.hostname, port: upstreamPort }, () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
      }
      upstreamSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstreamSocket.write(head)
      clientSocket.pipe(upstreamSocket)
      upstreamSocket.pipe(clientSocket)
    })
    sockets.add(upstreamSocket)
    upstreamSocket.once('close', () => sockets.delete(upstreamSocket))
    upstreamSocket.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstreamSocket.destroy())
  })
  return {
    async start(): Promise<string> {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
      const addr = server.address() as { port: number }
      return `http://127.0.0.1:${addr.port}`
    },
    setOffline(next: boolean) {
      offline = next
      if (next) {
        for (const s of sockets) s.destroy()
        sockets.clear()
        server.closeAllConnections?.()
      }
    },
    async close() {
      for (const s of sockets) s.destroy()
      sockets.clear()
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
    }
  }
}

async function readDaemonHistory(socketPath: string, token: string, payloadObj: object) {
  const payload = JSON.stringify(payloadObj)
  return new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        socketPath,
        path: '/session-control',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-lody-local-token': token,
          'x-lody-local-control': '1'
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', rejectReq)
    req.end(payload)
  })
}

test.setTimeout(360000)

async function runDailyGapsProbe(format: 'roost' | 'loro') {
  const isRoost = format === 'roost'
  const fmtHex = (label: string, len = 8) => derivedHex(isRoost ? label : `loro:${label}`, len)
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox, readDaemonInfo } =
    await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
  const { Flock, LoroDoc } = await import('../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
  const streamsLoro = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: true,
    enableDaemonStreamsWs: true,
    seedE2ee: false,
    rustBin: rustCliBin,
    scriptedAcpBin
  })
  const proxy = createOfflineProxy(server.readyInfo.convexUrl)
  const proxyUrl = await proxy.start()
  const {
    workspaceId,
    workspaceSlug,
    machineId: remoteMachineId,
    localProjectId,
    agentConfigId,
    agentType,
    testAccount: { email, password, userId }
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
  box.own(proxy.close)
  box.own(server.close)
  const tmpRoot = box.root
  const dataDir = box.dataDir
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const xdgStateDir = join(tmpRoot, 'xdg-state')
  const consoleLogPath = join(tmpRoot, 'console.log')
  await mkdir(homeDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(xdgStateDir, { recursive: true })
  await writeFile(
    join(profileDir, 'onboarding-state.json'),
    JSON.stringify({ completed: true }, null, 2),
    'utf8'
  )

  const requests = channel('http.server.request.start')
  const observe = (event: unknown) => {
    const { request, response } = event as { request: IncomingMessage; response: ServerResponse }
    if (request.socket.localPort !== Number(new URL(server.readyInfo.convexUrl).port)) return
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
  }
  requests.subscribe(observe)
  box.own(async () => {
    requests.unsubscribe(observe)
  })

  const pageErrors: string[] = []
  let app: ElectronApplication | undefined
  let page: Page | undefined
  const launch = async (): Promise<Page> => {
    const localHostPort = await getFreePort()
    const env = box.env({
      HOME: homeDir,
      XDG_STATE_HOME: xdgStateDir,
      LODY_PLATFORM: 'cloud',
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_E2E: '1',
      LODY_E2E_SHOW_WINDOW: '1',
      LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
      LODY_E2E_SELFHOST_URL: proxyUrl,
      LODY_E2EE_DEV_CUSTODY: '1',
      LODY_APP_SERVER_BIN: appServerBin,
      LODY_RUST_CLI_BIN: rustCliBin,
      LODY_PARITY_RUST_BIN: rustCliBin,
      LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
      LODY_ELECTRON_USER_DATA_DIR: profileDir,
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
      RUST_LOG: RUST_LOG_FILTER
    })
    delete env.LODY_NEXT
    app = await _electron.launch({
      executablePath,
      cwd: electronDir,
      env,
      args: [
        ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
          ? ['--no-sandbox', '--disable-dev-shm-usage']
          : []),
        mainEntry,
        '--user-data-dir=' + profileDir,
        '--lang=en-US',
        '--disable-background-networking',
        '--no-proxy-server',
        '--use-mock-keychain',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ],
      timeout: 60000
    })
    app.context().on('weberror', (err) => pageErrors.push(err.error().message))
    app.context().on('console', (msg) => {
      void appendFile(consoleLogPath, `[${msg.type()}] ${msg.text()}\n`)
    })
    page = await app.firstWindow({ timeout: 60000 })
    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    await expect
      .poll(
        () =>
          page!.evaluate(() =>
            (
              window as unknown as {
                ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
              }
            ).ipc.invoke('app.getAppServerBridgeStatus')
          ),
        { timeout: 30000 }
      )
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
    return page
  }

  const invoke = async <T = unknown>(c: string, ...args: unknown[]): Promise<T> =>
    page!.evaluate(
      ({ c, args }) =>
        (
          window as unknown as { ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> } }
        ).ipc.invoke(c, ...args),
      { c, args }
    ) as Promise<T>

  const bridge = async <T = unknown>(m: string, ...args: unknown[]): Promise<T> =>
    page!.evaluate(
      ({ m, args }) =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
          }
        ).__LODY_E2E_BRIDGE__[m](...args),
      { m, args }
    ) as Promise<T>

  const closeApp = async () => {
    if (app) {
      await closeDesktopApp(app).catch(() => undefined)
      app = undefined
      page = undefined
    }
  }

  const daemonInfo = await readDaemonInfo(server.dataDir)
  const copyHistory = async (sessionId: string, history: Array<Record<string, unknown>>) => {
    const raw = await readDaemonHistory(daemonInfo.controlSocketPath, daemonInfo.token, {
      type: 'session/history-write',
      machineId: remoteMachineId,
      workspaceId,
      sessionId,
      operation: 'copy_history',
      payload: { history }
    })
    const lines = raw.body.trim().split('\n').filter(Boolean)
    const last =
      lines.length > 0
        ? (JSON.parse(lines.at(-1)!) as {
            success?: boolean
            responses?: Array<{ success?: boolean }>
          })
        : null
    const ok = last?.success === true || last?.responses?.at(-1)?.success === true
    if (raw.status !== 200 || !ok) {
      throw new Error(`copy_history failed (${sessionId}): ${raw.status} ${raw.body.slice(0, 600)}`)
    }
  }

  const streamAuth = async () => 'parity-cloud-streams-token'
  const writeLoroHistory = async (sessionId: string, entries: Array<Record<string, unknown>>) => {
    const loroDoc = new LoroDoc()
    const historyList = loroDoc.getList('history')
    const chunkSize = 500
    for (let start = 0; start < entries.length; start += chunkSize) {
      const end = Math.min(entries.length, start + chunkSize)
      for (let i = start; i < end; i += 1) {
        historyList.push(entries[i]!)
      }
      loroDoc.commit()
    }
    const streamId = `${workspaceId}:s:${sessionId}`
    const loroStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(streamId)}`
    const ensureResp = await fetch(loroStreamUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${await streamAuth()}`
      }
    })
    if (![200, 201, 409].includes(ensureResp.status)) {
      throw new Error(`PUT ${loroStreamUrl} failed: ${ensureResp.status}`)
    }
    await ensureResp.arrayBuffer()
    const crdt = new streamsLoro.StreamsCrdt({
      streamUrl: loroStreamUrl,
      adapter: streamsLoro.createLoroDocAdapter(loroDoc),
      snapshotCodec: streamsSnapshotCodec,
      auth: streamAuth
    })
    await crdt.join()
    const syncRes = await crdt.sync()
    if (!syncRes.ok)
      throw new Error(`loro history sync failed (${sessionId}): ${JSON.stringify(syncRes)}`)
    await crdt.close?.()
  }
  const metaStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`
  const writeMeta = async (sessions: Array<{ id: string; meta: Record<string, unknown> }>) => {
    const ensure = await fetch(metaStreamUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${await streamAuth()}`
      }
    })
    if (![200, 201, 409].includes(ensure.status))
      throw new Error(`PUT meta failed ${ensure.status}`)
    await ensure.arrayBuffer()
    const flock = new Flock(`gaps-seed-${fmtHex('flock')}`)
    const crdt = new streamsFlock.StreamsCrdt({
      streamUrl: metaStreamUrl,
      adapter: streamsFlock.createFlockAdapter(flock),
      snapshotCodec: streamsSnapshotCodec,
      auth: streamAuth
    })
    await crdt.join()
    for (const s of sessions) {
      const room = `session-${s.id}`
      flock.set(['e', room], true)
      for (const [k, v] of Object.entries(s.meta)) {
        flock.set(['m', room, k], v)
      }
    }
    const res = await crdt.sync()
    if (!res.ok) throw new Error(`meta sync failed: ${JSON.stringify(res)}`)
    await crdt.close?.()
    flock.free?.()
  }

  const primaryProject = {
    kind: 'local',
    localProjectId,
    name: basename(server.projectDir),
    rootPath: server.projectDir
  }

  // Real local files for gap 1 (on remote machine + desktop local machine).
  const remoteFilePath = join(server.dataDir, 'remote-local-att.txt')
  const remoteFileContent = `remote-att-${fmtHex('remote-file')}`
  await writeFile(remoteFilePath, remoteFileContent, 'utf8')

  const localFilePath = join(tmpRoot, 'desktop-local-att.txt')
  const localFileContent = `local-att-${fmtHex('local-file')}`
  await writeFile(localFilePath, localFileContent, 'utf8')

  const localPngPath = join(tmpRoot, 'desktop-local-img.png')
  await writeFile(localPngPath, makeSolidPng(20, 140, 220))

  const attSessionId = `gap-att-${fmtHex('att-sid')}`
  const richSessionId = `gap-rich-${fmtHex('rich-sid')}`
  const searchSessionId = `gap-search10k-${fmtHex('search-sid')}`
  const earlyNeedle = `EARLYNEEDLE_${fmtHex('needle', 10)}`

  let failed = false
  try {
    // Launch and sign in first so we know desktop's own localMachineId.
    const p = await launch()
    await invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await invoke('auth.setActive', { organizationId: workspaceId })
    await p.evaluate((enableRoost) => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', enableRoost ? 'true' : 'false')
    }, isRoost)
    await p.reload()
    await waitForRuntimeReady(p)
    await bridge('navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId, runtimeReady: true })

    // Read desktop local machine id from dataDir.
    let desktopMachineId = ''
    for (const candidate of [
      join(dataDir, 'machine-id'),
      join(dataDir, 'run', 'app-server.json')
    ]) {
      if (existsSync(candidate)) {
        const text = (await readFile(candidate, 'utf8')).trim()
        if (!text.startsWith('{') && text) {
          desktopMachineId = text
          break
        }
      }
    }
    if (!desktopMachineId) {
      desktopMachineId = await p.evaluate(() => {
        const s = (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { localMachineId?: string } }
          }
        ).__LODY_E2E_BRIDGE__?.getState()
        return s?.localMachineId ?? ''
      })
    }
    console.log('[gaps] desktopMachineId=', desktopMachineId, 'remoteMachineId=', remoteMachineId)

    const nowMs = Date.UTC(2026, 11, 10, 0, 0, 0)
    await writeMeta([
      {
        id: attSessionId,
        meta: {
          id: attSessionId,
          machineId: remoteMachineId,
          userId,
          cliType: 'custom',
          agentType,
          agentConfigId,
          title: 'Gap1 Local Attachment',
          titleSource: 'user',
          isArchived: false,
          isPinned: false,
          createdAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs + 1000).toISOString(),
          lastMessageAt: nowMs + 1000,
          lastActivityAt: nowMs + 1000,
          lastReadAt: nowMs + 1000,
          status: { type: 'idle' },
          historyBackend: format,
          latestUserMsgId: 'gap-att-u1',
          lastHandledUserMsgId: 'gap-att-u1',
          project: primaryProject
        }
      },
      {
        id: richSessionId,
        meta: {
          id: richSessionId,
          machineId: remoteMachineId,
          userId,
          cliType: 'custom',
          agentType,
          agentConfigId,
          title: 'Gap2 Rich History',
          titleSource: 'user',
          isArchived: false,
          isPinned: false,
          createdAt: new Date(nowMs + 2000).toISOString(),
          updatedAt: new Date(nowMs + 3000).toISOString(),
          lastMessageAt: nowMs + 3000,
          lastActivityAt: nowMs + 3000,
          lastReadAt: nowMs + 3000,
          status: { type: 'idle' },
          historyBackend: format,
          latestUserMsgId: 'gap-rich-u2',
          lastHandledUserMsgId: 'gap-rich-u2',
          project: primaryProject
        }
      },
      {
        id: searchSessionId,
        meta: {
          id: searchSessionId,
          machineId: remoteMachineId,
          userId,
          cliType: 'custom',
          agentType,
          agentConfigId,
          title: 'Gap3 Search 10k',
          titleSource: 'user',
          isArchived: false,
          isPinned: false,
          createdAt: new Date(nowMs + 4000).toISOString(),
          updatedAt: new Date(nowMs + 10_004_000).toISOString(),
          lastMessageAt: nowMs + 10_004_000,
          lastActivityAt: nowMs + 10_004_000,
          lastReadAt: nowMs + 10_004_000,
          status: { type: 'idle' },
          historyBackend: format,
          latestUserMsgId: 's10k-msg-09998',
          lastHandledUserMsgId: 's10k-msg-09998',
          project: primaryProject
        }
      }
    ])

    // ---- Seed Gap 1: local_attachment (same-machine file, same-machine image, remote file) ----
    const attHistory: Array<Record<string, unknown>> = [
      {
        id: 'gap-att-u1',
        role: 'user',
        userId,
        timestamp: new Date(nowMs).toISOString(),
        status: 'handled',
        finished: true,
        items: [
          { type: 'text', text: 'Inspect these local attachments' },
          {
            type: 'local_attachment',
            kind: 'file',
            machineId: remoteMachineId,
            path: remoteFilePath,
            fileName: 'remote-local-att.txt',
            mimeType: 'text/plain',
            sizeBytes: Buffer.byteLength(remoteFileContent)
          },
          {
            type: 'local_attachment',
            kind: 'file',
            machineId: desktopMachineId || 'm-desktop-local',
            path: localFilePath,
            fileName: 'desktop-local-att.txt',
            mimeType: 'text/plain',
            sizeBytes: Buffer.byteLength(localFileContent)
          },
          {
            type: 'local_attachment',
            kind: 'image',
            machineId: desktopMachineId || 'm-desktop-local',
            path: localPngPath,
            fileName: 'desktop-local-img.png',
            mimeType: 'image/png',
            sizeBytes: 70
          }
        ]
      }
    ]
    if (isRoost) {
      await expect
        .poll(
          async () => {
            try {
              await copyHistory(attSessionId, attHistory)
              return 'ok'
            } catch (e) {
              return e instanceof Error ? e.message : String(e)
            }
          },
          { timeout: 30000, intervals: [250, 500, 1000] }
        )
        .toBe('ok')
    } else {
      await writeLoroHistory(attSessionId, attHistory)
    }

    // ---- Seed Gap 2: rich blocks in session history ----
    const richHistory: Array<Record<string, unknown>> = [
      {
        id: 'gap-rich-u1',
        role: 'user',
        userId,
        timestamp: new Date(nowMs + 2000).toISOString(),
        status: 'handled',
        finished: true,
        items: [
          {
            type: 'comment_reference',
            source: 'lody',
            path: 'src/app.ts',
            lineNumber: 12,
            side: 'additions',
            commentBody: 'Check null safety here',
            authorName: 'Ada'
          },
          { type: 'text', text: 'Please apply this review comment.' }
        ]
      },
      {
        id: 'gap-rich-u2',
        role: 'user',
        userId,
        timestamp: new Date(nowMs + 3000).toISOString(),
        status: 'handled',
        finished: true,
        replyTo: {
          turnId: 'gap-rich-u1',
          role: 'user',
          snippet: 'Please apply this review comment.'
        },
        items: [
          {
            type: 'text',
            text: 'Reply with @src/app.ts mention',
            spans: [
              {
                start: 11,
                end: 22,
                kind: 'mention',
                label: '@src/app.ts',
                target: 'src/app.ts'
              }
            ]
          }
        ]
      }
    ]
    if (isRoost) {
      await copyHistory(richSessionId, richHistory)
    } else {
      await writeLoroHistory(richSessionId, richHistory)
    }

    // ---- Seed Gap 3: 10,000-message session with early needle at index 4 ----
    const total = 10000
    const batchSize = 500
    const loroSearchEntries: Array<Record<string, unknown>> = []
    for (let start = 0; start < total; start += batchSize) {
      const batch: Array<Record<string, unknown>> = []
      const count = Math.min(batchSize, total - start)
      for (let off = 0; off < count; off += 1) {
        const i = start + off
        const pad = String(i).padStart(5, '0')
        const id = `s10k-msg-${pad}`
        const ts = new Date(nowMs + 4000 + i * 1000).toISOString()
        if (i % 2 === 0) {
          const text =
            i === 4
              ? `Early message #${pad} containing ${earlyNeedle} for jump check`
              : `Search10k user turn #${pad}`
          batch.push({
            id,
            role: 'user',
            userId,
            timestamp: ts,
            status: 'handled',
            finished: true,
            items: [{ type: 'text', text }]
          })
        } else {
          batch.push({
            id,
            role: 'assistant',
            userTurnId: `s10k-msg-${String(i - 1).padStart(5, '0')}`,
            timestamp: ts,
            status: 'handled',
            finished: true,
            items: [{ type: 'text', text: `Search10k assistant reply #${pad}` }]
          })
        }
      }
      if (isRoost) {
        await copyHistory(searchSessionId, batch)
      } else {
        loroSearchEntries.push(...batch)
      }
    }
    if (!isRoost) {
      await writeLoroHistory(searchSessionId, loroSearchEntries)
    }

    const stepFailures: Array<{ step: string; error: string }> = []
    const recordStepFailure = (step: string, err: unknown) => {
      stepFailures.push({ step, error: err instanceof Error ? err.message : String(err) })
    }

    // ======== PROBE 1: local_attachment preview & download ========
    await bridge('navigate', `/${workspaceSlug}/sessions/${attSessionId}`)
    const viewport = p.locator('[data-conversation-scroll-engine]:visible').first()
    await expect(viewport.getByText('Inspect these local attachments').first()).toBeVisible({
      timeout: 30000
    })
    await expect(viewport.getByText('remote-local-att.txt').first()).toBeVisible({ timeout: 15000 })
    await expect(viewport.getByText('desktop-local-att.txt').first()).toBeVisible({
      timeout: 15000
    })
    await expect
      .poll(
        () =>
          viewport.locator('img').evaluateAll((els) =>
            els.map((el) => ({
              alt: el.getAttribute('alt'),
              complete: (el as HTMLImageElement).complete,
              naturalWidth: (el as HTMLImageElement).naturalWidth
            }))
          ),
        { timeout: 15000 }
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ alt: 'desktop-local-img.png', complete: true, naturalWidth: 1 })
        ])
      )
    const attText = await viewport.innerText()
    const attImgs = await viewport.locator('img').evaluateAll((els) =>
      els.map((el) => ({
        alt: el.getAttribute('alt'),
        complete: (el as HTMLImageElement).complete,
        naturalWidth: (el as HTMLImageElement).naturalWidth
      }))
    )
    console.log('[GAP1:local_attachment]', JSON.stringify({ attText, attImgs }))

    // ======== PROBE 2: rich blocks render + live @mention send (online, offline->reconnect, restart) ========
    await bridge('navigate', `/${workspaceSlug}/sessions/${richSessionId}`)
    await expect(viewport.getByText('Please apply this review comment.').first()).toBeVisible({
      timeout: 30000
    })
    const richText = await viewport.innerText()
    const acpEvents = async () => {
      if (!existsSync(server.acpEventLogPath)) return []
      const raw = await readFile(server.acpEventLogPath, 'utf8')
      return raw
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event?: string; mode?: string; marker?: string })
    }
    const promptCountContaining = async (needle: string) => {
      const evs = await acpEvents()
      return evs.filter(
        (ev) => ev.event === 'prompt-start' && ev.mode !== 'title' && ev.marker === needle
      ).length
    }
    // Create a file in projectDir so @mention autocomplete picks it up.
    const mentionFileName = `gap-mention-${fmtHex('mention-file')}.txt`
    await writeFile(join(server.projectDir, mentionFileName), 'mention body\n', 'utf8')
    const composer = p
      .locator('#chat-prompt:visible, [data-keyboard-nav="composer"]:visible')
      .first()
    const sendBtn = p.locator('[data-testid="composer-send"]:visible').first()
    const richOnlineTag = `RICH_ONLINE_${fmtHex('rich-on')}`
    const richOfflineTag = `RICH_OFFLINE_${fmtHex('rich-off')}`

    // Helper: insert a real @file mention span via composer popup so send takes legacy fallback.
    const sendMentionMessage = async (tag: string) => {
      await composer.click()
      await composer.fill('')
      await composer.pressSequentially(`@${mentionFileName.slice(0, 12)}`)
      const option = p
        .locator('[role="listbox"] [role="option"], [role="option"]')
        .filter({ hasText: mentionFileName })
        .first()
      const picked = await option.isVisible({ timeout: 5000 }).catch(() => false)
      if (picked) {
        await option.click()
        await composer.pressSequentially(` [MARK:${tag}]`)
      } else {
        await composer.fill(`@${mentionFileName} [MARK:${tag}]`)
      }
      await expect(sendBtn).toBeEnabled({ timeout: 10000 })
      await sendBtn.click()
      return picked
    }

    const pickedOnline = await sendMentionMessage(richOnlineTag)
    await expect.poll(() => promptCountContaining(richOnlineTag), { timeout: 30000 }).toBe(1)

    // Offline -> send rich @mention -> verify no raw cloud_visibility_unavailable -> reconnect -> verify delivered exactly once.
    proxy.setOffline(true)
    const pickedOffline = await sendMentionMessage(richOfflineTag)
    await expect(viewport.getByText(richOfflineTag, { exact: false }).first()).toBeVisible({
      timeout: 15000
    })
    const offlineUiText = await viewport.innerText()
    const sawRawVisibilityCode = offlineUiText.includes('cloud_visibility_unavailable')
    if (sawRawVisibilityCode) {
      recordStepFailure(
        'GAP2:offline_visibility_copy',
        'offline rich message displayed raw cloud_visibility_unavailable code'
      )
    }
    proxy.setOffline(false)
    let offlineDeliveredCount = 0
    try {
      await expect.poll(() => promptCountContaining(richOfflineTag), { timeout: 30000 }).toBe(1)
      offlineDeliveredCount = await promptCountContaining(richOfflineTag)
    } catch (err) {
      offlineDeliveredCount = await promptCountContaining(richOfflineTag)
      recordStepFailure('GAP2:offline_delivery', err)
    }
    if (!richText.includes('Check null safety here')) {
      recordStepFailure('GAP2:comment_body', 'rich history missing review comment body')
    }
    if (!richText.includes('src/app.ts')) {
      recordStepFailure('GAP2:comment_path', 'rich history missing review comment path')
    }
    if (!richText.includes('@src/app.ts')) {
      recordStepFailure('GAP2:mention_text', 'rich history missing @src/app.ts mention text')
    }
    console.log(
      '[GAP2:rich_history]',
      JSON.stringify({
        hasCommentBody: richText.includes('Check null safety here'),
        hasCommentPath: richText.includes('src/app.ts'),
        hasMentionText: richText.includes('@src/app.ts'),
        pickedOnline,
        pickedOffline,
        sawRawVisibilityCode,
        offlineDeliveredCount,
        preview: richText.slice(0, 600)
      })
    )

    // ======== PROBE 3: 10,000-message Roost in-session search (tail open) + global search jump ========
    await bridge('navigate', `/${workspaceSlug}/sessions/${searchSessionId}`)
    await expect(viewport.getByText('Search10k assistant reply #09999').first()).toBeVisible({
      timeout: 30000
    })

    // 3b. In-session search (Ctrl+F) from fresh tail window
    const inStart = performance.now()
    await p.keyboard.press('Control+f')
    const searchInput = p
      .locator(
        'input[aria-label="Find in session"], input[placeholder="Find in session"], input[type="search"]'
      )
      .first()
    let inFoundMs: number | null = null
    let inHighlighted = false
    let inScrollDeltaUp = 0
    let inScrollDeltaDown = 0
    let inError: string | null = null
    try {
      await expect(searchInput).toBeVisible({ timeout: 10000 })
      await searchInput.fill(earlyNeedle)
      await expect(viewport.getByText(earlyNeedle, { exact: false }).first()).toBeVisible({
        timeout: 45000
      })
      inFoundMs = Math.round(performance.now() - inStart)
      inHighlighted = (await p.locator('mark[data-session-search-mark="true"]').count()) > 0
      const scrollBefore = await viewport.evaluate((el) => el.scrollTop)
      await viewport.evaluate((el) => {
        el.scrollTop = Math.max(0, el.scrollTop - 400)
      })
      await expect
        .poll(async () => viewport.evaluate((el) => el.scrollTop), { timeout: 5000 })
        .not.toBe(scrollBefore)
      const scrollUp = await viewport.evaluate((el) => el.scrollTop)
      inScrollDeltaUp = scrollUp - scrollBefore
      await viewport.evaluate((el) => {
        el.scrollTop = el.scrollTop + 600
      })
      await expect
        .poll(async () => viewport.evaluate((el) => el.scrollTop), { timeout: 5000 })
        .not.toBe(scrollUp)
      inScrollDeltaDown = (await viewport.evaluate((el) => el.scrollTop)) - scrollUp
    } catch (err) {
      inError = err instanceof Error ? err.message : String(err)
      recordStepFailure('GAP3:in_session_search', err)
    }
    console.log(
      '[GAP3:in_session_search]',
      JSON.stringify({ inFoundMs, inHighlighted, inScrollDeltaUp, inScrollDeltaDown, inError })
    )
    if (inError === null && !inHighlighted) {
      recordStepFailure(
        'GAP3:in_session_search_highlight',
        'in-session search match not highlighted'
      )
    }

    // 3a. Global search (Ctrl+K)
    await bridge('navigate', `/${workspaceSlug}/chat`)
    const gStart = performance.now()
    await p.keyboard.press('Control+k')
    const paletteInput = p.locator('[role="dialog"] input, input[placeholder*="Search"]').first()
    await expect(paletteInput).toBeVisible({ timeout: 10000 })
    await paletteInput.fill(earlyNeedle)
    const group = p.getByTestId(`conversation-search-group-${searchSessionId}`)
    let globalFoundMs: number | null = null
    let globalJumpMs: number | null = null
    let globalHighlighted = false
    let globalScrollDeltaUp = 0
    let globalScrollDeltaDown = 0
    let globalError: string | null = null
    try {
      await expect(group).toBeVisible({ timeout: 60000 })
      globalFoundMs = Math.round(performance.now() - gStart)
      const jumpStart = performance.now()
      await group.locator('[cmdk-item]').first().click()
      await expect(viewport.getByText(earlyNeedle, { exact: false }).first()).toBeVisible({
        timeout: 30000
      })
      globalJumpMs = Math.round(performance.now() - jumpStart)
      globalHighlighted = (await p.locator('[data-search-jump-highlighted="true"]').count()) > 0
      const scrollBefore = await viewport.evaluate((el) => el.scrollTop)
      await viewport.evaluate((el) => {
        el.scrollTop = Math.max(0, el.scrollTop - 400)
      })
      await expect
        .poll(async () => viewport.evaluate((el) => el.scrollTop), { timeout: 5000 })
        .not.toBe(scrollBefore)
      const scrollUp = await viewport.evaluate((el) => el.scrollTop)
      globalScrollDeltaUp = scrollUp - scrollBefore
      await viewport.evaluate((el) => {
        el.scrollTop = el.scrollTop + 600
      })
      await expect
        .poll(async () => viewport.evaluate((el) => el.scrollTop), { timeout: 5000 })
        .not.toBe(scrollUp)
      globalScrollDeltaDown = (await viewport.evaluate((el) => el.scrollTop)) - scrollUp
    } catch (err) {
      globalError = err instanceof Error ? err.message : String(err)
      console.log('[GAP3:global_search_error]', globalError)
      recordStepFailure('GAP3:global_search', globalError)
    }
    console.log(
      '[GAP3:global_search]',
      JSON.stringify({
        globalFoundMs,
        globalJumpMs,
        globalHighlighted,
        globalScrollDeltaUp,
        globalScrollDeltaDown,
        globalError
      })
    )
    if (globalError === null && !globalHighlighted) {
      recordStepFailure('GAP3:global_search_highlight', 'global search jump match not highlighted')
    }

    // Cold restart check for Gap 1 & Gap 2.
    await closeApp()
    const p2 = await launch()
    await waitForRuntimeReady(p2)
    await bridge('navigate', `/${workspaceSlug}/sessions/${attSessionId}`)
    const vp2 = p2.locator('[data-conversation-scroll-engine]:visible').first()
    await expect(vp2.getByText('Inspect these local attachments').first()).toBeVisible({
      timeout: 30000
    })
    await expect(vp2.getByText('remote-local-att.txt').first()).toBeVisible({ timeout: 15000 })
    await expect(vp2.getByText('desktop-local-att.txt').first()).toBeVisible({ timeout: 15000 })
    await expect
      .poll(
        () =>
          vp2.locator('img').evaluateAll((els) =>
            els.map((el) => ({
              alt: el.getAttribute('alt'),
              complete: (el as HTMLImageElement).complete,
              naturalWidth: (el as HTMLImageElement).naturalWidth
            }))
          ),
        { timeout: 15000 }
      )
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ alt: 'desktop-local-img.png', complete: true, naturalWidth: 1 })
        ])
      )
    console.log(
      '[GAP1:after_restart]',
      JSON.stringify({
        attText: await vp2.innerText(),
        attImgs: await vp2.locator('img').evaluateAll((els) =>
          els.map((el) => ({
            alt: el.getAttribute('alt'),
            complete: (el as HTMLImageElement).complete,
            naturalWidth: (el as HTMLImageElement).naturalWidth
          }))
        )
      })
    )
    await bridge('navigate', `/${workspaceSlug}/sessions/${richSessionId}`)
    await expect(vp2.getByText(richOnlineTag, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    const onlineCountAfterRestart = await promptCountContaining(richOnlineTag)
    const offlineCountAfterRestart = await promptCountContaining(richOfflineTag)
    const offlineVisibleAfterRestart = await vp2
      .getByText(richOfflineTag, { exact: false })
      .first()
      .isVisible()
      .catch(() => false)
    console.log(
      '[GAP2:after_restart]',
      JSON.stringify({
        onlineCount: onlineCountAfterRestart,
        offlineCount: offlineCountAfterRestart,
        offlineVisible: offlineVisibleAfterRestart
      })
    )
    if (onlineCountAfterRestart !== 1) {
      recordStepFailure(
        'GAP2:after_restart_online_count',
        `expected onlineCount=1, got ${onlineCountAfterRestart}`
      )
    }
    if (offlineCountAfterRestart !== 1) {
      recordStepFailure(
        'GAP2:after_restart_offline_count',
        `expected offlineCount=1, got ${offlineCountAfterRestart}`
      )
    }
    if (!offlineVisibleAfterRestart) {
      recordStepFailure(
        'GAP2:after_restart_offline_visible',
        'offline rich message not visible after cold restart'
      )
    }
    console.log(`[gaps:${format}] pageErrors=`, JSON.stringify(pageErrors))
    if (pageErrors.length > 0) {
      recordStepFailure('pageErrors', JSON.stringify(pageErrors))
    }
    expect(
      stepFailures,
      `daily-gaps (${format}) step failures (${stepFailures.length}): ${JSON.stringify(stepFailures, null, 2)}`
    ).toEqual([])
  } catch (err) {
    failed = true
    for (const [i, win] of (app?.windows() ?? []).entries()) {
      await win
        .screenshot({ path: test.info().outputPath(`gaps-${format}-fail-${i}.png`), timeout: 5000 })
        .catch(() => undefined)
    }
    throw err
  } finally {
    await closeApp()
    await box.close().catch(() => undefined)
    if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

test('daily gaps probe: (1) local_attachment preview/download, (2) rich input send/offline/restart, (3) 10k search jump', async () => {
  await runDailyGapsProbe('roost')
})

test('daily gaps probe (loro): (1) local_attachment preview/download, (2) rich input send/offline/restart, (3) 10k search jump', async () => {
  await runDailyGapsProbe('loro')
})
