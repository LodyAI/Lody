import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { createConnection, createServer, type Socket } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import {
  test,
  expect,
  _electron,
  type CDPSession,
  type ElectronApplication,
  type Page
} from '../../../../e2e/node_modules/@playwright/test'

const electronDir = resolve(__dirname, '../..')
const mainEntry = join(electronDir, 'out/main/index.js')
const executablePath = require('electron') as string

const defaultTargetBin = (name: string) => join('/tmp/lody-next-b-release-target/release', name)
const appServerBin = process.env.LODY_APP_SERVER_BIN?.trim() || defaultTargetBin('lody-app-server')
const rustCliBin =
  process.env.LODY_PARITY_RUST_BIN?.trim() ||
  process.env.LODY_RUST_CLI_BIN?.trim() ||
  defaultTargetBin('lody')
const scriptedAcpBin =
  process.env.LODY_SCRIPTED_ACP_BIN?.trim() || join(dirname(appServerBin), 'lody-scripted-acp')

// Configurable duration / scale (NOT part of the default test set).
const SOAK_MINUTES = Number(process.env.LODY_SOAK_MINUTES ?? 60)
const IDLE_MINUTES = Number(process.env.LODY_SOAK_IDLE_MINUTES ?? 10)
const CYCLE_ROUNDS = Number(process.env.LODY_SOAK_CYCLE_ROUNDS ?? 6)
const TOTAL_SESSIONS = Number(process.env.LODY_SOAK_SESSIONS ?? 2000)
const LARGE_ROOST_MESSAGES = Number(process.env.LODY_SOAK_LARGE_MESSAGES ?? 10040)
const MEDIUM_MESSAGES = Number(process.env.LODY_SOAK_MEDIUM_MESSAGES ?? 1000)
const SMALL_MESSAGES = Number(process.env.LODY_SOAK_SMALL_MESSAGES ?? 20)
const SAMPLE_INTERVAL_MS = Number(process.env.LODY_SOAK_SAMPLE_INTERVAL_MS ?? 60_000)
const ONLY_10K_SENDS = Number(process.env.LODY_SOAK_ONLY_10K_SENDS ?? 0)
const ROOST_BATCH_SIZE = 500
const META_BATCH_SIZE = 250

const LARGE_ROOST_ID = 'soak-roost-10k'
const MED_ROOST_ID = 'soak-roost-1k'
const MED_LORO_ID = 'soak-loro-1k'
const ACTIVE_ROOST_COUNT = 20
const ACTIVE_LORO_COUNT = 16
const BURIED_ROOST_TITLE = 'SoakNeedleRoost-0010'
const BURIED_LORO_TITLE = 'SoakNeedleLoro-0011'

const COMPOSER_SELECTOR = '#chat-prompt, [data-keyboard-nav="composer"]'
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_app_server::diagnostics=debug,lody_client::desktop_workspace=debug,lody_engine::session_loro::roost=debug'

// Generous timeout for 60-90+ minute soak runs.
test.setTimeout(Math.max(120, SOAK_MINUTES + IDLE_MINUTES + 40) * 60_000)

interface SampleRow {
  idx: number
  tsIso: string
  elapsedSec: number
  phase: string
  jsHeapUsedMb: number | null
  jsHeapTotalMb: number | null
  electronRssMb: number | null
  electronThreads: number | null
  electronFds: number | null
  electronCpuPct: number | null
  appServerPid: number | null
  appServerRssMb: number | null
  appServerThreads: number | null
  appServerFds: number | null
  appServerCpuPct: number | null
  daemonPid: number | null
  daemonRssMb: number | null
  daemonThreads: number | null
  daemonFds: number | null
  daemonCpuPct: number | null
  activeWatches: number | null
  watchOpenedTotal: number
  watchClosedTotal: number
  watchDetachTotal: number
  desktopDataDirMb: number | null
  desktopLogsDirMb: number | null
  remoteDataDirMb: number | null
  remoteLogsDirMb: number | null
  httpReqDelta: number
  wsUpgradeDelta: number
}

interface OpRecord {
  tsIso: string
  elapsedSec: number
  round: number
  op: string
  target?: string
  durationMs: number
  ok: boolean
  note?: string
}

interface ProcStat {
  rssKb: number | null
  threads: number | null
  fds: number | null
  cpuTicks: number | null
}

interface FaultProxy {
  readonly port: number
  readonly url: string
  setOffline(offline: boolean): void
  setCaptureIdle(capture: boolean): void
  drainCounts(): { http: number; ws: number }
  getIdleRequests(): Array<{ ts: string; method: string; path: string; detail: string }>
  close(): Promise<void>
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

function writeAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  return writeFile(tmpPath, content, 'utf8').then(() => rename(tmpPath, filePath))
}

async function createSoakProxy(listenPort: number, targetPort: () => number): Promise<FaultProxy> {
  let offline = false
  let captureIdle = false
  let httpCount = 0
  let wsCount = 0
  const idleRequests: Array<{ ts: string; method: string; path: string; detail: string }> = []
  const sockets = new Set<Socket>()

  const summarizeBody = (urlPath: string, body: Buffer): string => {
    if (!body.length) return ''
    const text = body.toString('utf8')
    if (
      urlPath.includes('/api/query') ||
      urlPath.includes('/api/mutation') ||
      urlPath.includes('/api/action')
    ) {
      try {
        const parsed = JSON.parse(text) as { path?: string; args?: unknown }
        if (typeof parsed.path === 'string') return parsed.path
      } catch {
        // fall through
      }
    }
    return text.slice(0, 120).replace(/\s+/g, ' ')
  }

  const server = createHttpServer((req, res) => {
    httpCount += 1
    if (offline) {
      req.socket.destroy()
      return
    }
    const urlPath = req.url ?? '/'
    const shouldCapture = captureIdle
    const chunks: Buffer[] = []
    if (shouldCapture) {
      req.on('data', (c: Buffer) => {
        if (chunks.length < 8) chunks.push(c)
      })
    }
    const forward = (body?: Buffer) => {
      if (shouldCapture) {
        let detail = body ? summarizeBody(urlPath, body) : ''
        if (urlPath.includes('/api/auth/get-session')) {
          const hdrs = {
            origin: req.headers.origin ?? null,
            referer: req.headers.referer ?? null,
            ua: req.headers['user-agent'] ?? null,
            sfs: req.headers['sec-fetch-site'] ?? null,
            auth: Boolean(req.headers.authorization),
            cookie: Boolean(req.headers.cookie),
            acrm: req.headers['access-control-request-method'] ?? null
          }
          detail = JSON.stringify(hdrs)
        }
        idleRequests.push({
          ts: new Date().toISOString(),
          method: req.method ?? 'GET',
          path: urlPath,
          detail
        })
      }
      const upstream = httpRequest(
        {
          host: '127.0.0.1',
          port: targetPort(),
          method: req.method,
          path: req.url,
          headers: req.headers
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
          upstreamRes.pipe(res)
        }
      )
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502).end()
        else res.destroy()
      })
      if (body && body.length > 0) upstream.end(body)
      else req.pipe(upstream)
    }

    if (shouldCapture) {
      req.on('end', () => forward(Buffer.concat(chunks)))
    } else {
      forward()
    }
  })

  server.on('upgrade', (req, clientSocket, head) => {
    wsCount += 1
    if (offline) {
      clientSocket.destroy()
      return
    }
    if (captureIdle) {
      idleRequests.push({
        ts: new Date().toISOString(),
        method: 'WS_UPGRADE',
        path: req.url ?? '/',
        detail: ''
      })
    }
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort() }, () => {
      const headers = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
      }
      upstream.write(`${headers.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    sockets.add(clientSocket as Socket)
    sockets.add(upstream)
    const dropBoth = () => {
      sockets.delete(clientSocket as Socket)
      sockets.delete(upstream)
      clientSocket.destroy()
      upstream.destroy()
    }
    clientSocket.on('error', dropBoth)
    upstream.on('error', dropBoth)
    clientSocket.on('close', () => {
      sockets.delete(clientSocket as Socket)
      upstream.destroy()
    })
    upstream.on('close', () => {
      sockets.delete(upstream)
      clientSocket.destroy()
    })
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', () => resolveListen())
  })

  return {
    port: listenPort,
    url: `http://127.0.0.1:${listenPort}`,
    setOffline(next: boolean) {
      offline = next
      if (next) {
        for (const sock of Array.from(sockets)) sock.destroy()
        sockets.clear()
      }
    },
    setCaptureIdle(next: boolean) {
      captureIdle = next
      if (next) idleRequests.length = 0
    },
    drainCounts() {
      const out = { http: httpCount, ws: wsCount }
      httpCount = 0
      wsCount = 0
      return out
    },
    getIdleRequests() {
      return [...idleRequests]
    },
    close() {
      for (const sock of Array.from(sockets)) sock.destroy()
      sockets.clear()
      return new Promise<void>((res) => server.close(() => res()))
    }
  }
}

const CLK_TCK = 100

async function readProcStat(pid: number | null): Promise<ProcStat> {
  if (!pid) return { rssKb: null, threads: null, fds: null, cpuTicks: null }
  let rssKb: number | null = null
  let threads: number | null = null
  let fds: number | null = null
  let cpuTicks: number | null = null
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8')
    const rss = status.match(/^VmRSS:\s+(\d+)\s+kB$/m)
    const thr = status.match(/^Threads:\s+(\d+)$/m)
    if (rss) rssKb = Number(rss[1])
    if (thr) threads = Number(thr[1])
  } catch {
    // exited
  }
  try {
    fds = (await readdir(`/proc/${pid}/fd`)).length
  } catch {
    // exited
  }
  try {
    const statLine = await readFile(`/proc/${pid}/stat`, 'utf8')
    const endComm = statLine.lastIndexOf(')')
    if (endComm > 0) {
      const rest = statLine.slice(endComm + 2).split(' ')
      const utime = Number(rest[11] ?? 0)
      const stime = Number(rest[12] ?? 0)
      if (Number.isFinite(utime) && Number.isFinite(stime)) cpuTicks = utime + stime
    }
  } catch {
    // exited
  }
  return { rssKb, threads, fds, cpuTicks }
}

function findChildPidByName(parentPid: number | undefined, needle: string): number | null {
  if (!parentPid) return null
  try {
    const out = execFileSync('ps', ['-eo', 'pid,ppid,args'], { encoding: 'utf8' })
    const rows = out
      .split('\n')
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^(\d+)\s+(\d+)\s+(.*)$/)
        return m ? { pid: Number(m[1]), ppid: Number(m[2]), args: m[3] } : null
      })
      .filter((r): r is { pid: number; ppid: number; args: string } => r !== null)
    const children = new Map<number, number[]>()
    for (const r of rows) {
      const list = children.get(r.ppid) ?? []
      list.push(r.pid)
      children.set(r.ppid, list)
    }
    const queue = [parentPid]
    const seen = new Set<number>()
    while (queue.length > 0) {
      const cur = queue.shift()!
      if (seen.has(cur)) continue
      seen.add(cur)
      const row = rows.find((r) => r.pid === cur)
      if (row && cur !== parentPid && row.args.includes(needle)) return cur
      for (const next of children.get(cur) ?? []) queue.push(next)
    }
  } catch {
    // ignore
  }
  return null
}

async function dirSizeMb(root: string): Promise<number | null> {
  if (!existsSync(root)) return 0
  let total = 0
  const stack = [root]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries
    try {
      entries = await readdir(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(cur, entry.name)
      try {
        if (entry.isDirectory()) stack.push(full)
        else if (entry.isFile()) total += (await stat(full)).size
      } catch {
        // transient file
      }
    }
  }
  return Math.round((total / (1024 * 1024)) * 100) / 100
}

async function readDaemonTraceLines(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const parts = await Promise.all(
    files.map((name) => readFile(join(root, name), 'utf8').catch(() => ''))
  )
  return parts.join('').split('\n').filter(Boolean)
}

interface WatchStats {
  opened: number
  closed: number
  detached: number
  active: number
  unclosedIds: number
}

function countActiveWatches(lines: string[]): WatchStats {
  let opened = 0
  let closed = 0
  let detached = 0
  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as {
        message?: unknown
        method?: unknown
        fields?: Record<string, unknown>
      }
      if (rec.message !== 'rpc completed') continue
      const method =
        (typeof rec.method === 'string' && rec.method) || String(rec.fields?.method ?? '')
      if (method === 'view/watch') opened += 1
      else if (method === 'watch/close') closed += 1
      else if (method === 'workspace/detach') detached += 1
    } catch {
      // ignore
    }
  }
  const active = Math.max(0, opened - closed)
  return { opened, closed, detached, active, unclosedIds: active }
}

function summarizeTraceLines(lines: string[]): Record<string, number> {
  const hist: Record<string, number> = {}
  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as {
        target?: unknown
        message?: unknown
        method?: unknown
        fields?: Record<string, unknown>
      }
      const method =
        (typeof rec.method === 'string' && rec.method) ||
        (typeof rec.fields?.method === 'string' && rec.fields.method) ||
        ''
      const op = typeof rec.fields?.op === 'string' ? rec.fields.op : ''
      const msg = typeof rec.message === 'string' ? rec.message : ''
      const key = `${String(rec.target ?? '')} | ${method || op || msg}`.trim()
      hist[key] = (hist[key] ?? 0) + 1
    } catch {
      // ignore
    }
  }
  return hist
}

function buildBatch(args: {
  start: number
  count: number
  userId: string
  baseMs: number
  prefix: string
}): Array<Record<string, unknown>> {
  const { start, count, userId, baseMs, prefix } = args
  const out: Array<Record<string, unknown>> = []
  for (let offset = 0; offset < count; offset += 1) {
    const i = start + offset
    const pad = String(i).padStart(5, '0')
    const id = `${prefix}-msg-${pad}`
    const timestamp = new Date(baseMs + i * 1000).toISOString()
    if (i % 2 === 0) {
      const text = `Soak user turn #${pad} synthetic prompt`
      out.push({
        id,
        role: 'user',
        userId,
        author: { v: 1, kind: 'human', userId, name: 'Ada Lovelace' },
        timestamp,
        status: 'handled',
        finished: true,
        fileDiff: [],
        inputConfig: { prompt: text },
        items: [{ type: 'text', text }]
      })
    } else {
      const parent = `${prefix}-msg-${String(i - 1).padStart(5, '0')}`
      const text = `Soak assistant reply #${pad} synthetic response`
      const items: Array<Record<string, unknown>> = [{ type: 'text', text }]
      if (i % 50 === 1) {
        items.push({
          type: 'tool_call',
          toolCallId: `tc-${prefix}-${pad}`,
          title: `Read mod_${pad}.ts`,
          kind: 'read',
          status: 'completed',
          rawInput: { path: `src/mod_${pad}.ts` },
          rawOutput: { lines: 80 },
          content: [{ type: 'text', text: `Loaded src/mod_${pad}.ts` }],
          locations: [{ path: `src/mod_${pad}.ts`, line: 1 }]
        })
      }
      out.push({
        id,
        role: 'assistant',
        userTurnId: parent,
        author: { v: 1, kind: 'agent', agentType: 'custom', name: 'Scripted' },
        timestamp,
        finished: true,
        endedAt: baseMs + i * 1000,
        items
      })
    }
  }
  return out
}

function linearSlopePerHour(points: Array<{ xHours: number; y: number }>): number | null {
  if (points.length < 2) return null
  const n = points.length
  const meanX = points.reduce((s, p) => s + p.xHours, 0) / n
  const meanY = points.reduce((s, p) => s + p.y, 0) / n
  let num = 0
  let den = 0
  for (const p of points) {
    const dx = p.xHours - meanX
    num += dx * (p.y - meanY)
    den += dx * dx
  }
  return den === 0 ? 0 : Math.round((num / den) * 100) / 100
}

function summarizeMetric(samples: SampleRow[], pick: (r: SampleRow) => number | null) {
  const pts = samples
    .map((r) => ({ xHours: r.elapsedSec / 3600, y: pick(r) }))
    .filter((p): p is { xHours: number; y: number } => p.y !== null && Number.isFinite(p.y))
  if (pts.length === 0) return null
  const mid = Math.floor(pts.length / 2)
  const firstHalf = pts.slice(0, Math.max(1, mid))
  const secondHalf = pts.slice(Math.max(1, mid))
  const mean = (arr: typeof pts) =>
    Math.round((arr.reduce((s, p) => s + p.y, 0) / arr.length) * 100) / 100
  return {
    start: pts[0]!.y,
    end: pts.at(-1)!.y,
    min: Math.min(...pts.map((p) => p.y)),
    max: Math.max(...pts.map((p) => p.y)),
    firstHalfMean: mean(firstHalf),
    secondHalfMean: mean(secondHalf),
    slopePerHour: linearSlopePerHour(pts)
  }
}

function percentile(values: number[], pct: number): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor((pct / 100) * sorted.length))
  return Math.round(sorted[idx]!)
}

async function closeDesktopApp(app: ElectronApplication, quitTimeoutMs = 20000): Promise<void> {
  const child = app.process()
  const timer = setTimeout(() => child.kill('SIGKILL'), quitTimeoutMs)
  try {
    await app.close()
  } finally {
    clearTimeout(timer)
  }
}

function csvCell(val: unknown): string {
  if (val === null || val === undefined) return ''
  const s = String(val)
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

test('main desktop cloud soak test (configurable duration)', async () => {
  await import('../../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox, readDaemonInfo } =
    await import('../../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
  const { Flock, LoroDoc } = await import('../../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock =
    await import('../../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
  const streamsLoro = await import('../../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')

  const outDir = process.env.LODY_SOAK_OUTPUT_DIR?.trim() || test.info().outputPath('soak')
  await mkdir(outDir, { recursive: true })
  const samplesCsvPath = join(outDir, 'soak-samples.csv')
  const opsCsvPath = join(outDir, 'soak-ops.csv')
  const reportJsonPath = join(outDir, 'soak-report.json')

  const sampleHeaders = [
    'idx',
    'tsIso',
    'elapsedSec',
    'phase',
    'jsHeapUsedMb',
    'jsHeapTotalMb',
    'electronRssMb',
    'electronThreads',
    'electronFds',
    'electronCpuPct',
    'appServerPid',
    'appServerRssMb',
    'appServerThreads',
    'appServerFds',
    'appServerCpuPct',
    'daemonPid',
    'daemonRssMb',
    'daemonThreads',
    'daemonFds',
    'daemonCpuPct',
    'activeWatches',
    'watchOpenedTotal',
    'watchClosedTotal',
    'watchDetachTotal',
    'desktopDataDirMb',
    'desktopLogsDirMb',
    'remoteDataDirMb',
    'remoteLogsDirMb',
    'httpReqDelta',
    'wsUpgradeDelta'
  ]
  const opHeaders = ['tsIso', 'elapsedSec', 'round', 'op', 'target', 'durationMs', 'ok', 'note']
  await writeFile(samplesCsvPath, `${sampleHeaders.join(',')}\n`, 'utf8')
  await writeFile(opsCsvPath, `${opHeaders.join(',')}\n`, 'utf8')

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
  const {
    convexUrl: upstreamUrl,
    workspaceId,
    workspaceSlug,
    machineId: primaryMachineId,
    localProjectId,
    agentConfigId,
    agentType,
    daemonPid: initialDaemonPid,
    testAccount: { email, password, userId }
  } = server.readyInfo
  const upstreamPort = Number(new URL(upstreamUrl).port)
  const proxyPort = await getFreePort()
  const proxy = await createSoakProxy(proxyPort, () => upstreamPort)

  const box = createIsolatedE2eeSandbox()
  box.own(async () => proxy.close())
  box.own(server.close)
  const tmpRoot = box.root
  const dataDir = box.dataDir
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const xdgStateDir = join(tmpRoot, 'xdg-state')
  await mkdir(homeDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(xdgStateDir, { recursive: true })
  await writeFile(
    join(profileDir, 'onboarding-state.json'),
    JSON.stringify({ completed: true }),
    'utf8'
  )

  const samples: SampleRow[] = []
  const opRecords: OpRecord[] = []
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const expectedReplyTokens = new Map<string, { sid: string; kind: 'send' | 'queue' }>()
  const stoppedTokens = new Set<string>()
  const anomalies: Array<{ ts: string; phase: string; op: string; message: string }> = []
  const testStartMs = Date.now()
  let app: ElectronApplication | undefined
  let page: Page | undefined
  let cdp: CDPSession | undefined
  let appServerPid: number | null = null
  const daemonPid: number | null = initialDaemonPid ?? null
  let prevCpu: {
    ts: number
    electron: number | null
    appServer: number | null
    daemon: number | null
  } = { ts: testStartMs, electron: null, appServer: null, daemon: null }
  let currentPhase = 'seed'
  let sampleIdx = 0

  const cpuPct = (prev: number | null, cur: number | null, elapsedSec: number): number | null => {
    if (prev === null || cur === null || elapsedSec <= 0) return null
    return Math.round(((cur - prev) / CLK_TCK / elapsedSec) * 10000) / 100
  }

  const takeSample = async (phase = currentPhase): Promise<SampleRow> => {
    const now = Date.now()
    const dtSec = Math.max(0.001, (now - prevCpu.ts) / 1000)
    const electronPid = app?.process()?.pid ?? null
    if (!appServerPid && electronPid) {
      appServerPid = findChildPidByName(electronPid, 'lody-app-server')
    }
    let jsHeapUsedMb: number | null = null
    let jsHeapTotalMb: number | null = null
    if (cdp) {
      try {
        await cdp.send('HeapProfiler.collectGarbage')
        const usage = (await cdp.send('Runtime.getHeapUsage')) as {
          usedSize: number
          totalSize: number
        }
        jsHeapUsedMb = Math.round((usage.usedSize / (1024 * 1024)) * 100) / 100
        jsHeapTotalMb = Math.round((usage.totalSize / (1024 * 1024)) * 100) / 100
      } catch {
        // window closing or transient CDP error
      }
    }
    const [
      eStat,
      aStat,
      dStat,
      traceLines,
      desktopDataDirMb,
      desktopLogsDirMb,
      remoteDataDirMb,
      remoteLogsDirMb
    ] = await Promise.all([
      readProcStat(electronPid),
      readProcStat(appServerPid),
      readProcStat(daemonPid),
      readDaemonTraceLines(dataDir),
      dirSizeMb(dataDir),
      dirSizeMb(join(dataDir, 'logs')),
      dirSizeMb(server.dataDir),
      dirSizeMb(join(server.dataDir, 'logs'))
    ])
    const counts = proxy.drainCounts()
    const row: SampleRow = {
      idx: sampleIdx++,
      tsIso: new Date(now).toISOString(),
      elapsedSec: Math.round((now - testStartMs) / 1000),
      phase,
      jsHeapUsedMb,
      jsHeapTotalMb,
      electronRssMb: eStat.rssKb !== null ? Math.round((eStat.rssKb / 1024) * 10) / 10 : null,
      electronThreads: eStat.threads,
      electronFds: eStat.fds,
      electronCpuPct: cpuPct(prevCpu.electron, eStat.cpuTicks, dtSec),
      appServerPid,
      appServerRssMb: aStat.rssKb !== null ? Math.round((aStat.rssKb / 1024) * 10) / 10 : null,
      appServerThreads: aStat.threads,
      appServerFds: aStat.fds,
      appServerCpuPct: cpuPct(prevCpu.appServer, aStat.cpuTicks, dtSec),
      daemonPid,
      daemonRssMb: dStat.rssKb !== null ? Math.round((dStat.rssKb / 1024) * 10) / 10 : null,
      daemonThreads: dStat.threads,
      daemonFds: dStat.fds,
      daemonCpuPct: cpuPct(prevCpu.daemon, dStat.cpuTicks, dtSec),
      ...(() => {
        const ws = countActiveWatches(traceLines)
        return {
          activeWatches: ws.active,
          watchOpenedTotal: ws.opened,
          watchClosedTotal: ws.closed,
          watchDetachTotal: ws.detached
        }
      })(),
      desktopDataDirMb,
      desktopLogsDirMb,
      remoteDataDirMb,
      remoteLogsDirMb,
      httpReqDelta: counts.http,
      wsUpgradeDelta: counts.ws
    }
    prevCpu = {
      ts: now,
      electron: eStat.cpuTicks,
      appServer: aStat.cpuTicks,
      daemon: dStat.cpuTicks
    }
    samples.push(row)
    await appendFile(
      samplesCsvPath,
      `${sampleHeaders.map((k) => csvCell((row as unknown as Record<string, unknown>)[k])).join(',')}\n`,
      'utf8'
    )
    console.log(
      `[SOAK #${row.idx} ${phase} t=${row.elapsedSec}s] heap=${row.jsHeapUsedMb}MB eRSS=${row.electronRssMb}MB asRSS=${row.appServerRssMb}MB dRSS=${row.daemonRssMb}MB thr=${row.electronThreads}/${row.appServerThreads}/${row.daemonThreads} fd=${row.electronFds}/${row.appServerFds}/${row.daemonFds} cpu=${row.electronCpuPct}/${row.appServerCpuPct}/${row.daemonCpuPct}% watches=${row.activeWatches}(+${row.watchOpenedTotal}/-${row.watchClosedTotal}/det=${row.watchDetachTotal}) data=${row.desktopDataDirMb}/${row.remoteDataDirMb}MB http=${row.httpReqDelta}`
    )
    return row
  }

  const recordOp = async (
    round: number,
    op: string,
    target: string | undefined,
    startedAt: number,
    ok: boolean,
    note?: string
  ) => {
    const rec: OpRecord = {
      tsIso: new Date().toISOString(),
      elapsedSec: Math.round((Date.now() - testStartMs) / 1000),
      round,
      op,
      target,
      durationMs: Math.round(performance.now() - startedAt),
      ok,
      note
    }
    opRecords.push(rec)
    await appendFile(
      opsCsvPath,
      `${opHeaders.map((k) => csvCell((rec as unknown as Record<string, unknown>)[k])).join(',')}\n`,
      'utf8'
    )
    if (!ok) {
      anomalies.push({
        ts: rec.tsIso,
        phase: currentPhase,
        op,
        message: `${target ?? ''}: ${note ?? 'failed'}`
      })
      console.warn(
        `[SOAK ANOMALY] ${currentPhase} r=${round} ${op} ${target ?? ''} (${rec.durationMs}ms): ${note ?? ''}`
      )
    }
  }

  try {
    // --- 1. Seed 2,000 sessions + 10k Roost + 1k Roost + 1k Loro + 36 active sessions ---
    console.log(
      `[SOAK] Seeding workspace: sessions=${TOTAL_SESSIONS}, large=${LARGE_ROOST_MESSAGES}, med=${MEDIUM_MESSAGES}, soak=${SOAK_MINUTES}m, idle=${IDLE_MINUTES}m, outDir=${outDir}`
    )
    const streamAuth = async () => 'parity-cloud-streams-token'
    const metaStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`
    const primaryProject = {
      kind: 'local',
      localProjectId,
      name: basename(server.projectDir),
      rootPath: server.projectDir
    }
    const nowBaseMs = Date.UTC(2026, 11, 1, 0, 0, 0)
    const daemonInfo = await readDaemonInfo(server.dataDir)

    const copyHistory = async (sessionId: string, history: Array<Record<string, unknown>>) => {
      const payload = JSON.stringify({
        type: 'session/history-write',
        machineId: primaryMachineId,
        workspaceId,
        sessionId,
        operation: 'copy_history',
        payload: { history }
      })
      const raw = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            socketPath: daemonInfo.controlSocketPath,
            path: '/session-control',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              'x-lody-local-token': daemonInfo.token,
              'x-lody-local-control': '1'
            }
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () =>
              resolveReq({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8')
              })
            )
          }
        )
        req.on('error', rejectReq)
        req.write(payload)
        req.end()
      })
      const lines = raw.body.trim().split('\n').filter(Boolean)
      const last = lines.length
        ? (JSON.parse(lines.at(-1)!) as {
            success?: boolean
            responses?: Array<{ success?: boolean }>
          })
        : null
      const ok = last?.success === true || last?.responses?.at(-1)?.success === true
      if (raw.status !== 200 || !ok) {
        throw new Error(
          `copy_history failed for ${sessionId}: ${raw.status} ${raw.body.slice(0, 400)}`
        )
      }
    }

    const writeLoroHistory = async (sessionId: string, entries: Array<Record<string, unknown>>) => {
      const doc = new LoroDoc()
      const list = doc.getList('history')
      for (const e of entries) list.push(e)
      doc.commit()
      const streamId = `${workspaceId}:s:${sessionId}`
      const loroUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(streamId)}`
      const ensureResp = await fetch(loroUrl, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          authorization: `Bearer ${await streamAuth()}`
        }
      })
      expect(
        ensureResp.status === 200 || ensureResp.status === 201 || ensureResp.status === 409
      ).toBe(true)
      await ensureResp.arrayBuffer()
      const crdt = new streamsLoro.StreamsCrdt({
        streamUrl: loroUrl,
        adapter: streamsLoro.createLoroDocAdapter(doc),
        snapshotCodec: streamsSnapshotCodec,
        auth: streamAuth
      })
      await crdt.join()
      const res = await crdt.sync()
      expect(res.ok).toBe(true)
      await crdt.close?.()
    }

    const writeMetaBatch = async (populate: (flock: InstanceType<typeof Flock>) => void) => {
      const flock = new Flock(`soak-seed-${randomUUID().slice(0, 8)}`)
      const crdt = new streamsFlock.StreamsCrdt({
        streamUrl: metaStreamUrl,
        adapter: streamsFlock.createFlockAdapter(flock),
        snapshotCodec: streamsSnapshotCodec,
        auth: streamAuth
      })
      await crdt.join()
      populate(flock)
      const res = await crdt.sync()
      expect(res.ok).toBe(true)
      await crdt.close?.()
      flock.free?.()
    }

    const writeSession = (
      flock: InstanceType<typeof Flock>,
      id: string,
      fields: Record<string, unknown>
    ) => {
      const room = `session-${id}`
      flock.set(['e', room], true)
      for (const [k, v] of Object.entries(fields)) flock.set(['m', room, k], v)
    }

    const activeRoostIds = Array.from(
      { length: ACTIVE_ROOST_COUNT },
      (_, i) => `soak-roost-${String(i).padStart(2, '0')}`
    )
    const activeLoroIds = Array.from(
      { length: ACTIVE_LORO_COUNT },
      (_, i) => `soak-loro-${String(i).padStart(2, '0')}`
    )
    const largeStartMs = nowBaseMs + (TOTAL_SESSIONS + 50) * 60_000

    await writeMetaBatch((flock) => {
      const addHeadline = (
        id: string,
        title: string,
        backend: 'roost' | 'loro',
        msgCount: number,
        pinned: boolean,
        offsetSec: number
      ) => {
        const lastMs = largeStartMs + (msgCount - 1 + offsetSec) * 1000
        writeSession(flock, id, {
          id,
          machineId: primaryMachineId,
          userId,
          cliType: 'custom',
          agentType,
          agentConfigId,
          title,
          titleSource: 'user',
          isArchived: false,
          isPinned: pinned,
          createdAt: new Date(largeStartMs).toISOString(),
          updatedAt: new Date(lastMs).toISOString(),
          lastMessageAt: lastMs,
          lastActivityAt: lastMs,
          lastReadAt: lastMs,
          status: { type: 'idle' },
          historyBackend: backend,
          latestUserMsgId: `${id}-msg-${String(msgCount - 2).padStart(5, '0')}`,
          lastHandledUserMsgId: `${id}-msg-${String(msgCount - 2).padStart(5, '0')}`,
          project: primaryProject
        })
      }
      addHeadline(LARGE_ROOST_ID, 'Soak Large Roost 10k', 'roost', LARGE_ROOST_MESSAGES, true, 100)
      addHeadline(MED_ROOST_ID, 'Soak Medium Roost 1k', 'roost', MEDIUM_MESSAGES, true, 90)
      addHeadline(MED_LORO_ID, 'Soak Medium Loro 1k', 'loro', MEDIUM_MESSAGES, true, 80)
      activeRoostIds.forEach((id, i) =>
        addHeadline(id, `Soak Active Roost ${i}`, 'roost', SMALL_MESSAGES, i < 2, 70 - i)
      )
      activeLoroIds.forEach((id, i) =>
        addHeadline(id, `Soak Active Loro ${i}`, 'loro', SMALL_MESSAGES, i < 2, 40 - i)
      )
    })

    // Wait for remote daemon to pick up the headline metas, then seed Roost histories.
    await expect
      .poll(
        async () => {
          try {
            await copyHistory(
              LARGE_ROOST_ID,
              buildBatch({
                start: 0,
                count: Math.min(ROOST_BATCH_SIZE, LARGE_ROOST_MESSAGES),
                userId,
                baseMs: largeStartMs,
                prefix: LARGE_ROOST_ID
              })
            )
            return 'ok'
          } catch (err) {
            return err instanceof Error ? err.message : String(err)
          }
        },
        { timeout: 30000, intervals: [250, 500, 1000] }
      )
      .toBe('ok')
    for (let start = ROOST_BATCH_SIZE; start < LARGE_ROOST_MESSAGES; start += ROOST_BATCH_SIZE) {
      await copyHistory(
        LARGE_ROOST_ID,
        buildBatch({
          start,
          count: Math.min(ROOST_BATCH_SIZE, LARGE_ROOST_MESSAGES - start),
          userId,
          baseMs: largeStartMs,
          prefix: LARGE_ROOST_ID
        })
      )
    }
    for (let start = 0; start < MEDIUM_MESSAGES; start += ROOST_BATCH_SIZE) {
      await copyHistory(
        MED_ROOST_ID,
        buildBatch({
          start,
          count: Math.min(ROOST_BATCH_SIZE, MEDIUM_MESSAGES - start),
          userId,
          baseMs: largeStartMs,
          prefix: MED_ROOST_ID
        })
      )
    }
    for (const id of activeRoostIds) {
      await copyHistory(
        id,
        buildBatch({ start: 0, count: SMALL_MESSAGES, userId, baseMs: largeStartMs, prefix: id })
      )
    }
    await writeLoroHistory(
      MED_LORO_ID,
      buildBatch({
        start: 0,
        count: MEDIUM_MESSAGES,
        userId,
        baseMs: largeStartMs,
        prefix: MED_LORO_ID
      })
    )
    for (const id of activeLoroIds) {
      await writeLoroHistory(
        id,
        buildBatch({ start: 0, count: SMALL_MESSAGES, userId, baseMs: largeStartMs, prefix: id })
      )
    }

    const headlineCount = 3 + activeRoostIds.length + activeLoroIds.length
    const extraCount = Math.max(0, TOTAL_SESSIONS - headlineCount)
    for (let start = 0; start < extraCount; start += META_BATCH_SIZE) {
      const end = Math.min(extraCount, start + META_BATCH_SIZE)
      await writeMetaBatch((flock) => {
        for (let i = start; i < end; i += 1) {
          const pad = String(i).padStart(4, '0')
          const sid = `soak-bg-${pad}`
          const isRoost = i % 2 === 0
          const ts = nowBaseMs + i * 60_000
          const title =
            i === 10
              ? BURIED_ROOST_TITLE
              : i === 11
                ? BURIED_LORO_TITLE
                : `Soak Background ${isRoost ? 'Roost' : 'Loro'} ${pad}`
          writeSession(flock, sid, {
            id: sid,
            machineId: primaryMachineId,
            userId,
            cliType: 'custom',
            agentType,
            agentConfigId,
            title,
            titleSource: 'user',
            isArchived: i !== 10 && i !== 11 && i % 10 === 0,
            isPinned: false,
            createdAt: new Date(ts - 15_000).toISOString(),
            updatedAt: new Date(ts).toISOString(),
            lastMessageAt: ts,
            lastActivityAt: ts,
            lastReadAt: ts,
            status: { type: i !== 10 && i !== 11 && i % 10 === 0 ? 'archived' : 'idle' },
            historyBackend: isRoost ? 'roost' : 'loro',
            latestUserMsgId: 'seed-u-0',
            lastHandledUserMsgId: 'seed-u-0',
            project: primaryProject
          })
        }
      })
    }

    // --- 2. Launch real Electron Desktop through FaultProxy ---
    currentPhase = 'startup'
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
      LODY_E2E_SELFHOST_URL: proxy.url,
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
        '--enable-precise-memory-info',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ],
      timeout: 90000
    })
    const ctx = app.context()
    ctx.on('weberror', (err) => pageErrors.push(err.error().message))
    ctx.on('console', (msg) => {
      const text = msg.text()
      if (
        msg.type() === 'error' &&
        /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
      ) {
        reactErrors.push(text)
      }
    })
    page = await app.firstWindow({ timeout: 60000 })
    cdp = await ctx.newCDPSession(page)

    const invoke = <T = unknown>(channel: string, ...args: unknown[]): Promise<T> =>
      page!.evaluate(
        ({ ch, a }) =>
          (
            window as unknown as {
              ipc: { invoke: (c: string, ...x: unknown[]) => Promise<unknown> }
            }
          ).ipc.invoke(ch, ...a),
        { ch: channel, a: args }
      ) as Promise<T>

    const bridge = <T = unknown>(fn: string, ...args: unknown[]): Promise<T> =>
      page!.evaluate(
        ({ name, a }) =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__: Record<string, (...x: unknown[]) => unknown>
            }
          ).__LODY_E2E_BRIDGE__[name](...a),
        { name: fn, a: args }
      ) as Promise<T>

    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    await expect
      .poll(() => invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    await invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await invoke('auth.setActive', { organizationId: workspaceId })
    await page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'true')
      localStorage.setItem('lody-queued-message-behavior', JSON.stringify('queue'))
    })
    await page.reload()
    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 90000 }
    )
    await bridge('navigate', `/${workspaceSlug}/chat`)
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 60000 })

    // Create second workspace for workspace-switch soak ops.
    const ws2Slug = `soak-ws2-${randomUUID().slice(0, 6)}`
    const ws2Res = await invoke<{ data?: { id?: string } }>('auth.createOrganization', {
      name: 'Soak Workspace 2',
      slug: ws2Slug
    })
    const ws2Id = ws2Res?.data?.id ?? null

    // Baseline sample after startup.
    await takeSample('startup')

    const navigateSession = async (sid: string, targetWsSlug = workspaceSlug) => {
      await bridge('navigate', `/${targetWsSlug}/sessions/${sid}`)
      await expect(page!).toHaveURL(new RegExp(`#/[^/]+/sessions/${sid}(?:\\?.*)?$`, 'u'), {
        timeout: 45000
      })
      await expect(page!.locator(`[data-window-session-stream-ready="${sid}"]`)).toBeVisible({
        timeout: 60000
      })
    }

    const cycleSet = [
      LARGE_ROOST_ID,
      MED_ROOST_ID,
      MED_LORO_ID,
      activeRoostIds[0]!,
      activeLoroIds[0]!,
      activeRoostIds[1]!
    ]

    const captureHeapSnapshot = async (label: string) => {
      if (process.env.LODY_SOAK_HEAP_SNAPSHOTS !== '1' || !cdp) return
      const snapPath = join(outDir, `heap-${label}.heapsnapshot`)
      const chunks: string[] = []
      const onChunk = (ev: { chunk?: string }) => {
        if (typeof ev.chunk === 'string') chunks.push(ev.chunk)
      }
      try {
        await cdp.send('HeapProfiler.enable')
        await cdp.send('HeapProfiler.collectGarbage')
        await cdp.send('HeapProfiler.collectGarbage')
        cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk)
        await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false })
        await writeFile(snapPath, chunks.join(''), 'utf8')
        console.log(
          `[SOAK] Heap snapshot written: ${snapPath} (${Math.round((chunks.reduce((n, s) => n + s.length, 0) / 1024 / 1024) * 10) / 10} MB)`
        )
      } catch (err) {
        console.warn(`[SOAK] Heap snapshot ${label} failed:`, err)
      } finally {
        cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk)
        await cdp.send('HeapProfiler.disable').catch(() => undefined)
      }
    }

    const dumpStreamFailure = async (label: string, sid: string, needle: string, token: string) => {
      try {
        const dom = await page!.evaluate(
          ({ needleText, sessionId }) => {
            const vp = document.querySelector(
              '[data-conversation-scroll-engine]'
            ) as HTMLElement | null
            const text = vp?.textContent ?? ''
            const turns = vp ? vp.querySelectorAll('[data-conversation-turn-id]').length : 0
            const ready = document.querySelector(
              `[data-window-session-stream-ready="${sessionId}"]`
            )
            return {
              hasViewport: Boolean(vp),
              hasReadyAttr: Boolean(ready),
              turns,
              inTextContent: text.includes(needleText),
              tailText: text.slice(-240).replace(/\s+/g, ' '),
              scrollTop: vp?.scrollTop ?? null,
              scrollHeight: vp?.scrollHeight ?? null,
              clientHeight: vp?.clientHeight ?? null,
              url: location.hash
            }
          },
          { needleText: needle, sessionId: sid }
        )
        const acpRaw = await readFile(server.acpEventLogPath, 'utf8').catch(() => '')
        const acpHits = acpRaw
          .split('\n')
          .filter((l) => l.includes(token))
          .slice(-5)
        const dTrace = (await readDaemonTraceLines(dataDir)).slice(-12)
        const diag = { label, sid, needle, token, dom, acpHits, recentDesktopTrace: dTrace }
        console.log(`[SOAK DIAG] ${JSON.stringify(diag)}`)
        return JSON.stringify(diag).slice(0, 1200)
      } catch (err) {
        return `diag-failed:${err instanceof Error ? err.message : String(err)}`
      }
    }

    // --- 3. Fixed-set cycle PRE-check ---
    currentPhase = 'cycle_pre'
    for (let r = 0; r < CYCLE_ROUNDS; r += 1) {
      for (const sid of cycleSet) {
        const t0 = performance.now()
        try {
          await navigateSession(sid)
          await recordOp(r, 'cycle_pre_switch', sid, t0, true)
        } catch (err) {
          await recordOp(
            r,
            'cycle_pre_switch',
            sid,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
      }
      await takeSample('cycle_pre')
    }
    await captureHeapSnapshot('pre')

    let lastSampleMs = Date.now()
    const maybeSample = async () => {
      if (Date.now() - lastSampleMs >= SAMPLE_INTERVAL_MS) {
        lastSampleMs = Date.now()
        await takeSample(currentPhase)
      }
    }

    if (ONLY_10K_SENDS > 0) {
      currentPhase = 'high_freq_10k'
      const viewport = page.locator('[data-conversation-scroll-engine]')
      const composer = page.locator(COMPOSER_SELECTOR).first()
      const sendBtn = page.getByTestId('composer-send')
      const stopBtn = page.getByTestId('composer-stop')
      await navigateSession(LARGE_ROOST_ID)
      for (let i = 1; i <= ONLY_10K_SENDS; i += 1) {
        const token = `hf10k-${i}-${randomUUID().slice(0, 6)}`
        const rel = `hfrel-${i}-${randomUUID().slice(0, 6)}`
        const hold = join(tmpRoot, `soak-hf-${randomUUID()}`)
        const t0 = performance.now()
        try {
          await composer.fill(`[MARK:${token}] [SCRIPTED:HOLD:${hold}]`)
          await expect(sendBtn).toBeEnabled({ timeout: 20000 })
          await sendBtn.click()
          expectedReplyTokens.set(token, { sid: LARGE_ROOST_ID, kind: 'send' })
          await expect(viewport.getByText(`[MARK:${token}]`, { exact: false }).first()).toBeVisible(
            { timeout: 20000 }
          )
          await expect.poll(() => existsSync(join(hold, 'entered')), { timeout: 60000 }).toBe(true)
          await writeAtomic(join(hold, 'release'), rel)
          await expect(
            viewport.getByText(`Hold released: ${rel}`, { exact: false }).first()
          ).toBeVisible({ timeout: 60000 })
          await expect(stopBtn).toBeHidden({ timeout: 30000 })
          await recordOp(i, 'hf_10k_send', LARGE_ROOST_ID, t0, true)
        } catch (err) {
          await writeAtomic(join(hold, 'release'), rel).catch(() => undefined)
          const diag = await dumpStreamFailure(
            `hf_10k_send-${i}`,
            LARGE_ROOST_ID,
            `Hold released: ${rel}`,
            token
          )
          await recordOp(
            i,
            'hf_10k_send',
            LARGE_ROOST_ID,
            t0,
            false,
            `${err instanceof Error ? err.message : String(err)} | ${diag}`
          )
        }
        if (i % 10 === 0) await maybeSample()
      }
      await takeSample('high_freq_10k_done')
    }

    // --- 4. Main soak loop ---
    currentPhase = 'soak'
    const soakDeadlineMs = ONLY_10K_SENDS > 0 ? 0 : Date.now() + SOAK_MINUTES * 60_000

    const allPool = [LARGE_ROOST_ID, MED_ROOST_ID, MED_LORO_ID, ...activeRoostIds, ...activeLoroIds]
    // Use pinned sessions (activeRoostIds[0]/[1]) so they are always visible in the initial sidebar page.
    const renameTargetId = activeRoostIds[0]!
    const archiveTargetId = activeRoostIds[1]!
    let round = 0

    while (Date.now() < soakDeadlineMs) {
      round += 1
      const viewport = page.locator('[data-conversation-scroll-engine]')
      const composer = page.locator(COMPOSER_SELECTOR).first()
      const sendBtn = page.getByTestId('composer-send')
      const stopBtn = page.getByTestId('composer-stop')

      // Op 1: Switch across 5 distinct sessions (mix Roost + Loro + large).
      for (let k = 0; k < 5; k += 1) {
        const sid = allPool[(round * 5 + k) % allPool.length]!
        const t0 = performance.now()
        try {
          await navigateSession(sid)
          await recordOp(round, 'switch_session', sid, t0, true)
        } catch (err) {
          await recordOp(
            round,
            'switch_session',
            sid,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      // Op 2: Send + streaming reply (alternating Roost active, Roost 10k, Loro active).
      {
        const sendSid =
          round % 3 === 0
            ? LARGE_ROOST_ID
            : round % 3 === 1
              ? activeRoostIds[round % 10]!
              : activeLoroIds[round % 10]!
        const token = `soak-send-r${round}-${randomUUID().slice(0, 6)}`
        const rel = `rel-${randomUUID().slice(0, 6)}`
        const hold = join(tmpRoot, `soak-hold-${randomUUID()}`)
        const t0 = performance.now()
        try {
          await navigateSession(sendSid)
          await composer.fill(`[MARK:${token}] [SCRIPTED:HOLD:${hold}]`)
          await expect(sendBtn).toBeEnabled({ timeout: 20000 })
          await sendBtn.click()
          expectedReplyTokens.set(token, { sid: sendSid, kind: 'send' })
          await expect(viewport.getByText(`[MARK:${token}]`, { exact: false }).first()).toBeVisible(
            { timeout: 20000 }
          )
          await expect.poll(() => existsSync(join(hold, 'entered')), { timeout: 60000 }).toBe(true)
          await writeAtomic(join(hold, 'release'), rel)
          await expect(
            viewport.getByText(`Hold released: ${rel}`, { exact: false }).first()
          ).toBeVisible({ timeout: 60000 })
          await expect(stopBtn).toBeHidden({ timeout: 30000 })
          await recordOp(round, 'send_stream', sendSid, t0, true)
        } catch (err) {
          await writeAtomic(join(hold, 'release'), rel).catch(() => undefined)
          const diag = await dumpStreamFailure(
            `send_stream-r${round}`,
            sendSid,
            `Hold released: ${rel}`,
            token
          )
          await recordOp(
            round,
            'send_stream',
            sendSid,
            t0,
            false,
            `${err instanceof Error ? err.message : String(err)} | ${diag}`
          )
        }
        await maybeSample()
      }

      // Op 3: Stop mid-stream (every 2 rounds; A line owns stop semantics — record cleanly).
      if (round % 2 === 0) {
        const sid = activeRoostIds[(round + 3) % 10]!
        const token = `soak-stop-r${round}-${randomUUID().slice(0, 6)}`
        const hold = join(tmpRoot, `soak-stop-${randomUUID()}`)
        const t0 = performance.now()
        try {
          await navigateSession(sid)
          await composer.fill(`[MARK:${token}] [SCRIPTED:HOLD:${hold}]`)
          await expect(sendBtn).toBeEnabled({ timeout: 20000 })
          await sendBtn.click()
          stoppedTokens.add(token)
          await expect.poll(() => existsSync(join(hold, 'entered')), { timeout: 45000 }).toBe(true)
          await expect(stopBtn).toBeVisible({ timeout: 15000 })
          await stopBtn.click()
          await expect(stopBtn).toBeHidden({ timeout: 30000 })
          await writeAtomic(join(hold, 'release'), 'after-stop').catch(() => undefined)
          await recordOp(round, 'stop_stream', sid, t0, true)
        } catch (err) {
          await writeAtomic(join(hold, 'release'), 'err-release').catch(() => undefined)
          await recordOp(
            round,
            'stop_stream',
            sid,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      // Op 4: Queue while streaming (every 3 rounds).
      if (round % 3 === 1) {
        const sid = activeRoostIds[(round + 5) % 10]!
        const t1 = `soak-q1-r${round}-${randomUUID().slice(0, 6)}`
        const t2 = `soak-q2-r${round}-${randomUUID().slice(0, 6)}`
        const rel = `qrel-${randomUUID().slice(0, 6)}`
        const hold = join(tmpRoot, `soak-q-${randomUUID()}`)
        const t0 = performance.now()
        try {
          await navigateSession(sid)
          await composer.fill(`[MARK:${t1}] [SCRIPTED:HOLD:${hold}]`)
          await expect(sendBtn).toBeEnabled({ timeout: 20000 })
          await sendBtn.click()
          expectedReplyTokens.set(t1, { sid, kind: 'send' })
          await expect.poll(() => existsSync(join(hold, 'entered')), { timeout: 45000 }).toBe(true)
          await composer.fill(`[MARK:${t2}]`)
          await expect(sendBtn).toBeEnabled({ timeout: 15000 })
          await sendBtn.click()
          expectedReplyTokens.set(t2, { sid, kind: 'queue' })
          await page.waitForTimeout(400)
          await writeAtomic(join(hold, 'release'), rel)
          await expect(
            viewport.getByText(`Hold released: ${rel}`, { exact: false }).first()
          ).toBeVisible({ timeout: 60000 })
          await expect(viewport.getByText(`[MARK:${t2}]`, { exact: false }).first()).toBeVisible({
            timeout: 45000
          })
          await expect(stopBtn).toBeHidden({ timeout: 30000 })
          await recordOp(round, 'queue_drain', sid, t0, true)
        } catch (err) {
          await writeAtomic(join(hold, 'release'), rel).catch(() => undefined)
          const diag = await dumpStreamFailure(`queue_drain-r${round}`, sid, `[MARK:${t2}]`, t2)
          await recordOp(
            round,
            'queue_drain',
            sid,
            t0,
            false,
            `${err instanceof Error ? err.message : String(err)} | ${diag}`
          )
        }
        await maybeSample()
      }

      // Op 5: Paginate upward through older history on large/medium sessions.
      {
        const sid = round % 3 === 0 ? LARGE_ROOST_ID : round % 3 === 1 ? MED_ROOST_ID : MED_LORO_ID
        const t0 = performance.now()
        try {
          await navigateSession(sid)
          const boxRect = await viewport.boundingBox()
          if (boxRect) {
            await page.mouse.move(boxRect.x + boxRect.width / 2, boxRect.y + boxRect.height / 2)
            for (let i = 0; i < 6; i += 1) {
              await page.mouse.wheel(0, -1400)
              await page.waitForTimeout(150)
            }
          }
          await recordOp(round, 'paginate_older', sid, t0, true)
        } catch (err) {
          await recordOp(
            round,
            'paginate_older',
            sid,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      // Op 6: Search buried title via CommandPalette (C line owns search index — record cleanly).
      if (round % 2 === 1) {
        const needle = round % 4 === 1 ? BURIED_ROOST_TITLE : BURIED_LORO_TITLE
        const t0 = performance.now()
        try {
          await page.keyboard.press('Control+k')
          const input = page
            .locator('[role="dialog"] input, input[placeholder*="Search" i]')
            .first()
          await expect(input).toBeVisible({ timeout: 8000 })
          await input.fill(needle)
          await expect(
            page.locator('[role="dialog"], [cmdk-root]').getByText(needle, { exact: false }).first()
          ).toBeVisible({ timeout: 15000 })
          await page.keyboard.press('Escape')
          await recordOp(round, 'search_title', needle, t0, true)
        } catch (err) {
          await page.keyboard.press('Escape').catch(() => undefined)
          await recordOp(
            round,
            'search_title',
            needle,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      // Op 7: Open & close second window (every 3 rounds).
      if (round % 3 === 0) {
        const sid = activeRoostIds[round % 10]!
        const t0 = performance.now()
        try {
          const beforeCount = app.windows().length
          await invoke('app.openWindow', { workspace: workspaceSlug, sessionId: sid })
          await expect
            .poll(() => app!.windows().length, { timeout: 20000 })
            .toBeGreaterThan(beforeCount)
          const win2 = app.windows().at(-1)!
          await win2.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => undefined)
          await win2.waitForTimeout(800)
          await win2.close()
          await expect.poll(() => app!.windows().length, { timeout: 15000 }).toBe(beforeCount)
          await recordOp(round, 'second_window', sid, t0, true)
        } catch (err) {
          await recordOp(
            round,
            'second_window',
            sid,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      // Op 8: Switch workspace & back (every 4 rounds).
      if (ws2Id && round % 4 === 0) {
        const t0 = performance.now()
        try {
          await invoke('auth.setActive', { organizationId: ws2Id })
          await bridge('navigate', `/${ws2Slug}/chat`)
          await expect
            .poll(() => bridge('getState'), { timeout: 45000 })
            .toMatchObject({ workspaceId: ws2Id, runtimeReady: true })
          await invoke('auth.setActive', { organizationId: workspaceId })
          await bridge('navigate', `/${workspaceSlug}/chat`)
          await expect
            .poll(() => bridge('getState'), { timeout: 45000 })
            .toMatchObject({ workspaceId, runtimeReady: true })
          await recordOp(round, 'switch_workspace', ws2Slug, t0, true)
        } catch (err) {
          await invoke('auth.setActive', { organizationId: workspaceId }).catch(() => undefined)
          await bridge('navigate', `/${workspaceSlug}/chat`).catch(() => undefined)
          await recordOp(
            round,
            'switch_workspace',
            ws2Slug,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      // Op 9: Network disconnect & recover (every 5 rounds).
      if (round % 5 === 0) {
        const t0 = performance.now()
        try {
          proxy.setOffline(true)
          await page.waitForTimeout(3000)
          proxy.setOffline(false)
          await expect
            .poll(() => bridge('getState'), { timeout: 30000 })
            .toMatchObject({ runtimeReady: true })
          await navigateSession(activeRoostIds[0]!)
          await recordOp(round, 'offline_recover', undefined, t0, true)
        } catch (err) {
          proxy.setOffline(false)
          await recordOp(
            round,
            'offline_recover',
            undefined,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      // Op 10: Rename & archive/restore on pinned sessions (every 4 rounds).
      // The project group preview caps at MAX_VISIBLE_SESSIONS (5), and this soak seeds 7 pinned
      // sessions, so expand "Show more" until the target row is rendered before interacting.
      if (round % 4 === 2) {
        const ensureSidebarRowVisible = async (sid: string) => {
          const row = page!.locator(`[data-sidebar-session-id="${sid}"]`).first()
          if (await row.isVisible().catch(() => false)) return row
          for (let i = 0; i < 6; i += 1) {
            const moreBtn = page!.getByRole('button', { name: /^(Show more|显示更多)$/i }).first()
            if (await moreBtn.isVisible().catch(() => false)) {
              await moreBtn.click().catch(() => undefined)
              await page!.waitForTimeout(150)
            }
            if (await row.isVisible().catch(() => false)) return row
          }
          return row
        }

        const newTitle = `Soak Renamed r${round}`
        const t0 = performance.now()
        try {
          await bridge('navigate', `/${workspaceSlug}/chat`)
          const row = await ensureSidebarRowVisible(renameTargetId)
          await expect(row).toBeVisible({ timeout: 20000 })
          await row.click({ button: 'right' })
          await page
            .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
            .first()
            .click()
          await page.getByRole('dialog').last().locator('textarea, input').first().fill(newTitle)
          await page
            .getByRole('dialog')
            .last()
            .getByRole('button', { name: /^(Save|保存)$/u })
            .first()
            .click()
          await expect(row.getByText(newTitle, { exact: false })).toBeVisible({ timeout: 15000 })
          await recordOp(round, 'rename_session', renameTargetId, t0, true)
        } catch (err) {
          await page.keyboard.press('Escape').catch(() => undefined)
          await recordOp(
            round,
            'rename_session',
            renameTargetId,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }

        const t1 = performance.now()
        try {
          const row = await ensureSidebarRowVisible(archiveTargetId)
          await expect(row).toBeVisible({ timeout: 20000 })
          await row.click({ button: 'right' })
          await page
            .getByRole('menuitem', { name: /Archive/i })
            .first()
            .click()
          await expect(row).toHaveCount(0, { timeout: 15000 })
          await bridge('navigate', `/${workspaceSlug}/archive`)
          const unarchiveBtn = page
            .locator('button[aria-label*="Unarchive" i], button[aria-label*="Restore" i]')
            .first()
          await expect(unarchiveBtn).toBeVisible({ timeout: 15000 })
          await unarchiveBtn.click()
          await bridge('navigate', `/${workspaceSlug}/chat`)
          const restoredRow = await ensureSidebarRowVisible(archiveTargetId)
          await expect(restoredRow).toBeVisible({ timeout: 20000 })
          await recordOp(round, 'archive_restore', archiveTargetId, t1, true)
        } catch (err) {
          await page.keyboard.press('Escape').catch(() => undefined)
          await bridge('navigate', `/${workspaceSlug}/chat`).catch(() => undefined)
          await recordOp(
            round,
            'archive_restore',
            archiveTargetId,
            t1,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
        await maybeSample()
      }

      await maybeSample()
    }

    // --- 5. Fixed-set cycle POST-check ---
    currentPhase = 'cycle_post'
    for (let r = 0; r < CYCLE_ROUNDS; r += 1) {
      for (const sid of cycleSet) {
        const t0 = performance.now()
        try {
          await navigateSession(sid)
          await recordOp(r, 'cycle_post_switch', sid, t0, true)
        } catch (err) {
          await recordOp(
            r,
            'cycle_post_switch',
            sid,
            t0,
            false,
            err instanceof Error ? err.message : String(err)
          )
        }
      }
      await takeSample('cycle_post')
    }
    await captureHeapSnapshot('post')

    // --- 6. Idle check (10 minutes default, zero user ops) ---
    currentPhase = 'idle'
    await bridge('navigate', `/${workspaceSlug}/chat`)
    const desktopTraceBeforeIdle = (await readDaemonTraceLines(dataDir)).length
    const remoteTraceBeforeIdle = (await readDaemonTraceLines(server.dataDir)).length
    proxy.setCaptureIdle(true)
    await takeSample('idle_start')
    for (let m = 1; m <= IDLE_MINUTES; m += 1) {
      await page.waitForTimeout(Math.min(60_000, SAMPLE_INTERVAL_MS))
      await takeSample('idle')
    }
    const idleRequests = proxy.getIdleRequests()
    proxy.setCaptureIdle(false)
    const desktopIdleTrace = (await readDaemonTraceLines(dataDir)).slice(desktopTraceBeforeIdle)
    const remoteIdleTrace = (await readDaemonTraceLines(server.dataDir)).slice(
      remoteTraceBeforeIdle
    )

    // Group idle requests by method + path + detail.
    const idleReqSummary: Record<string, number> = {}
    for (const r of idleRequests) {
      const key = `${r.method} ${r.path.split('?')[0]} ${r.detail}`.trim()
      idleReqSummary[key] = (idleReqSummary[key] ?? 0) + 1
    }

    // --- 7. Verify zero lost / zero duplicate executions ---
    const acpLines = (await readFile(server.acpEventLogPath, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
    const promptStarts = new Map<string, number>()
    for (const line of acpLines) {
      try {
        const ev = JSON.parse(line) as { event?: string; marker?: string }
        if (ev.event === 'prompt-start' && typeof ev.marker === 'string') {
          promptStarts.set(ev.marker, (promptStarts.get(ev.marker) ?? 0) + 1)
        }
      } catch {
        // ignore
      }
    }
    const missingTokens: string[] = []
    const duplicateTokens: Array<{ token: string; count: number }> = []
    for (const [token] of expectedReplyTokens) {
      const c = promptStarts.get(token) ?? 0
      if (c === 0) missingTokens.push(token)
      else if (c > 1) duplicateTokens.push({ token, count: c })
    }
    for (const token of stoppedTokens) {
      const c = promptStarts.get(token) ?? 0
      if (c > 1) duplicateTokens.push({ token, count: c })
    }

    // --- 8. Trend summary (drop first 2 warmup soak samples) ---
    const soakSamples = samples.filter((s) => s.phase === 'soak')
    const steadySamples = soakSamples.length > 4 ? soakSamples.slice(2) : soakSamples
    const idleSamples = samples.filter((s) => s.phase === 'idle')
    const cyclePreSamples = samples.filter((s) => s.phase === 'cycle_pre')
    const cyclePostSamples = samples.filter((s) => s.phase === 'cycle_post')

    const opSummary: Record<
      string,
      {
        count: number
        failures: number
        earlyP50: number | null
        lateP50: number | null
        p95: number | null
      }
    > = {}
    const byOp = new Map<string, OpRecord[]>()
    for (const r of opRecords) {
      const list = byOp.get(r.op) ?? []
      list.push(r)
      byOp.set(r.op, list)
    }
    for (const [op, list] of byOp) {
      const durs = list.map((x) => x.durationMs)
      const half = Math.max(1, Math.floor(durs.length / 2))
      opSummary[op] = {
        count: list.length,
        failures: list.filter((x) => !x.ok).length,
        earlyP50: percentile(durs.slice(0, half), 50),
        lateP50: percentile(durs.slice(half), 50),
        p95: percentile(durs, 95)
      }
    }

    const report = {
      params: {
        SOAK_MINUTES,
        IDLE_MINUTES,
        CYCLE_ROUNDS,
        TOTAL_SESSIONS,
        LARGE_ROOST_MESSAGES,
        MEDIUM_MESSAGES,
        SAMPLE_INTERVAL_MS
      },
      sampleCount: samples.length,
      watchAudit: {
        opened: samples.at(-1)?.watchOpenedTotal ?? 0,
        closed: samples.at(-1)?.watchClosedTotal ?? 0,
        detached: samples.at(-1)?.watchDetachTotal ?? 0,
        activeEstimate: samples.at(-1)?.activeWatches ?? 0
      },
      soakTrends: {
        jsHeapUsedMb: summarizeMetric(steadySamples, (r) => r.jsHeapUsedMb),
        electronRssMb: summarizeMetric(steadySamples, (r) => r.electronRssMb),
        appServerRssMb: summarizeMetric(steadySamples, (r) => r.appServerRssMb),
        daemonRssMb: summarizeMetric(steadySamples, (r) => r.daemonRssMb),
        electronThreads: summarizeMetric(steadySamples, (r) => r.electronThreads),
        appServerThreads: summarizeMetric(steadySamples, (r) => r.appServerThreads),
        daemonThreads: summarizeMetric(steadySamples, (r) => r.daemonThreads),
        electronFds: summarizeMetric(steadySamples, (r) => r.electronFds),
        appServerFds: summarizeMetric(steadySamples, (r) => r.appServerFds),
        daemonFds: summarizeMetric(steadySamples, (r) => r.daemonFds),
        activeWatches: summarizeMetric(steadySamples, (r) => r.activeWatches),
        desktopDataDirMb: summarizeMetric(steadySamples, (r) => r.desktopDataDirMb),
        desktopLogsDirMb: summarizeMetric(steadySamples, (r) => r.desktopLogsDirMb),
        remoteDataDirMb: summarizeMetric(steadySamples, (r) => r.remoteDataDirMb),
        remoteLogsDirMb: summarizeMetric(steadySamples, (r) => r.remoteLogsDirMb)
      },
      cycleComparison: {
        pre: {
          jsHeapUsedMb: summarizeMetric(cyclePreSamples, (r) => r.jsHeapUsedMb),
          appServerRssMb: summarizeMetric(cyclePreSamples, (r) => r.appServerRssMb),
          activeWatches: summarizeMetric(cyclePreSamples, (r) => r.activeWatches)
        },
        post: {
          jsHeapUsedMb: summarizeMetric(cyclePostSamples, (r) => r.jsHeapUsedMb),
          appServerRssMb: summarizeMetric(cyclePostSamples, (r) => r.appServerRssMb),
          activeWatches: summarizeMetric(cyclePostSamples, (r) => r.activeWatches)
        }
      },
      idleCheck: {
        electronCpuPct: summarizeMetric(idleSamples, (r) => r.electronCpuPct),
        appServerCpuPct: summarizeMetric(idleSamples, (r) => r.appServerCpuPct),
        daemonCpuPct: summarizeMetric(idleSamples, (r) => r.daemonCpuPct),
        totalHttpRequests: idleRequests.length,
        requestHistogram: idleReqSummary,
        desktopTraceLines: desktopIdleTrace.length,
        desktopTraceHistogram: summarizeTraceLines(desktopIdleTrace),
        desktopTraceSample: desktopIdleTrace.slice(0, 20),
        remoteTraceLines: remoteIdleTrace.length,
        remoteTraceHistogram: summarizeTraceLines(remoteIdleTrace),
        remoteTraceSample: remoteIdleTrace.slice(0, 20)
      },
      opSummary,
      integrity: {
        expectedTokens: expectedReplyTokens.size,
        stoppedTokens: stoppedTokens.size,
        missingTokens,
        duplicateTokens,
        pageErrors,
        reactErrors,
        anomalyCount: anomalies.length,
        anomalies
      },
      artifacts: { outDir, samplesCsvPath, opsCsvPath, reportJsonPath }
    }
    await writeFile(reportJsonPath, JSON.stringify(report, null, 2), 'utf8')
    console.log('[SOAK] REPORT:', JSON.stringify(report, null, 2))

    expect(pageErrors, 'page errors during soak').toEqual([])
    expect(reactErrors, 'react errors during soak').toEqual([])
    expect(missingTokens, 'lost messages during soak').toEqual([])
    expect(duplicateTokens, 'duplicate executions during soak').toEqual([])
  } finally {
    if (process.env.LODY_SOAK_SAVE_TRACES === '1') {
      const savedDir = join(outDir, 'traces')
      await mkdir(savedDir, { recursive: true }).catch(() => undefined)
      await writeFile(
        join(savedDir, 'desktop-trace.jsonl'),
        (await readDaemonTraceLines(dataDir)).join('\n') + '\n',
        'utf8'
      ).catch(() => undefined)
      await writeFile(
        join(savedDir, 'remote-trace.jsonl'),
        (await readDaemonTraceLines(server.dataDir)).join('\n') + '\n',
        'utf8'
      ).catch(() => undefined)
      await writeFile(
        join(savedDir, 'acp-events.jsonl'),
        await readFile(server.acpEventLogPath, 'utf8').catch(() => ''),
        'utf8'
      ).catch(() => undefined)
    }
    if (app) await closeDesktopApp(app).catch(() => undefined)
    await box.close().catch(() => undefined)
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})
