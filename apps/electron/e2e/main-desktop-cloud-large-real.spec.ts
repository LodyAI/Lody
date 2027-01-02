import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { DatabaseSync } from 'node:sqlite'
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import { getCaseRng, resolveLocalCliHostEnv } from './lib/host-endpoint.mts'

const electronDir = resolve(__dirname, '..')
const mainEntry = join(electronDir, 'out', 'main', 'index.js')
const executablePath = require('electron') as string
const appServerBin =
  process.env.LODY_APP_SERVER_BIN?.trim() || '/tmp/cargo-target-cline-c/release/lody-app-server'
const rustCliBin = process.env.LODY_RUST_CLI_BIN?.trim() || '/tmp/cargo-target-cline-c/release/lody'
const scriptedAcpBin =
  process.env.LODY_SCRIPTED_ACP_BIN?.trim() || '/tmp/cargo-target-cline-c/release/lody-scripted-acp'

const COMPOSER_SELECTOR = '#chat-prompt, [data-keyboard-nav="composer"]'
const RUST_LOG_FILTER =
  'warn,lody_diagnostics::pipeline=debug,lody_app_server::router_dispatch=debug,lody_app_server::router_helpers=debug,lody_app_server::next=debug,lody_app_server::diagnostics=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug,loro_repo_engine=debug'
const SAMPLES = Number(process.env.LODY_REAL_SCALE_SAMPLES || 5)
const TOTAL_SESSIONS = Number(process.env.LODY_REAL_SCALE_SESSIONS || 2000)
const LARGE_MESSAGE_COUNT = Number(process.env.LODY_REAL_SCALE_LARGE_MESSAGES || 10000)
const TOOL_PAYLOAD_BYTES = Number(process.env.LODY_REAL_SCALE_TOOL_BYTES || 11000)

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

interface StatSummary {
  n: number
  median: number
  min: number
  max: number
  raw: number[]
}

function summarize(xs: number[]): StatSummary {
  const sorted = [...xs].sort((a, b) => a - b)
  return {
    n: xs.length,
    median: sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)]! : -1,
    min: sorted[0] ?? -1,
    max: sorted.at(-1) ?? -1,
    raw: xs
  }
}

function dropOsFileCache(paths: string[]): {
  dropped: number
  totalBytes: number
  errors: string[]
} {
  const existing = paths.filter((p) => existsSync(p))
  if (existing.length === 0) return { dropped: 0, totalBytes: 0, errors: [] }
  const py = `
import json, os, sys
dropped = 0
total = 0
errors = []
for p in sys.argv[1:]:
    try:
        st = os.stat(p)
        total += st.st_size
        fd = os.open(p, os.O_RDONLY)
        try:
            os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
            dropped += 1
        finally:
            os.close(fd)
    except Exception as e:
        errors.append(f"{p}: {e}")
print(json.dumps({"dropped": dropped, "totalBytes": total, "errors": errors}))
`
  const out = execFileSync('python3', ['-c', py, ...existing], { encoding: 'utf8' })
  return JSON.parse(out.trim()) as { dropped: number; totalBytes: number; errors: string[] }
}

function readProcCpuTicks(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const afterParen = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/)
    const utime = Number(afterParen[11] ?? NaN)
    const stime = Number(afterParen[12] ?? NaN)
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null
    return utime + stime
  } catch {
    return null
  }
}

function readProcRssKb(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
    return m ? Number(m[1]) : null
  } catch {
    return null
  }
}

function findPidsMatching(needle1: string, needle2?: string): number[] {
  const out: number[] = []
  try {
    for (const ent of readdirSync('/proc')) {
      if (!/^\d+$/.test(ent)) continue
      try {
        const cmd = readFileSync(`/proc/${ent}/cmdline`, 'utf8')
        if (cmd.includes(needle1) && (!needle2 || cmd.includes(needle2))) out.push(Number(ent))
      } catch {}
    }
  } catch {}
  return out
}

async function uploadSyntheticImage(
  baseUrl: string,
  token: string,
  workspaceId: string,
  sessionId: string,
  fileName: string
): Promise<{ imageId: string; fileName: string; sizeBytes: number }> {
  const res = await fetch(
    `${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/session-images/upload`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-session-id': sessionId,
        'x-file-name': fileName,
        'x-file-mime-type': 'image/png'
      },
      body: PNG_1X1
    }
  )
  if (!res.ok) throw new Error(`image upload failed (${res.status}): ${await res.text()}`)
  const body = (await res.json()) as {
    image: { imageId: string; fileName: string; sizeBytes: number }
  }
  return body.image
}

async function readDaemonTrace(dataDir: string): Promise<string[]> {
  const logDir = join(dataDir, 'logs')
  if (!existsSync(logDir)) return []
  const files = readdirSync(logDir)
    .filter((f) => f.startsWith('daemon-') && f.endsWith('.jsonl'))
    .sort()
  if (files.length === 0) return []
  const text = await readFile(join(logDir, files.at(-1)!), 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean)
}

function parseRpcCompleted(lines: string[]): Array<{ method: string; durationMs: number | null }> {
  const out: Array<{ method: string; durationMs: number | null }> = []
  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as {
        target?: string
        message?: string
        method?: string
        duration_ms?: number
        fields?: { method?: string; duration_ms?: number; elapsed_ms?: number }
      }
      const isCompleted =
        (rec.message === 'rpc completed' && rec.target === 'lody_app_server::router_dispatch') ||
        (rec.message === 'slow rpc completed' && rec.target === 'lody_app_server::diagnostics')
      if (!isCompleted) continue
      const fields = rec.fields ?? {}
      const method =
        typeof rec.method === 'string'
          ? rec.method
          : typeof fields.method === 'string'
            ? fields.method
            : ''
      if (!method) continue
      const durationMs =
        typeof rec.duration_ms === 'number'
          ? rec.duration_ms
          : typeof fields.duration_ms === 'number'
            ? fields.duration_ms
            : typeof fields.elapsed_ms === 'number'
              ? fields.elapsed_ms
              : null
      out.push({ method, durationMs })
    } catch {}
  }
  return out
}

async function closeDesktopApp(app: ElectronApplication | undefined): Promise<void> {
  if (!app) return
  try {
    await Promise.race([
      app.close(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('close timeout')), 15000))
    ])
  } catch {
    try {
      app.process()?.kill('SIGKILL')
    } catch {}
  }
}

async function navigateToSession(page: Page, workspaceSlug: string, sessionId: string) {
  await page.evaluate(
    (path) =>
      (
        window as unknown as {
          __LODY_E2E_BRIDGE__: { navigate: (p: string) => unknown }
        }
      ).__LODY_E2E_BRIDGE__.navigate(path),
    `/${workspaceSlug}/sessions/${sessionId}`
  )
}

function computeRoostRemoteId(row: {
  remote_id: string
  base_url: string
  bucket: string | null
  space: string | null
  aad_domain: string | null
  encrypted: number
  routes_json: string | null
}): Buffer {
  const h = createHash('sha256')
  h.update('lody-loro-repo-roost-remote-v1\0')
  const pushStr = (v: string) => {
    const b = Buffer.from(v, 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length, 0)
    h.update(len)
    h.update(b)
  }
  pushStr(row.remote_id)
  pushStr(row.base_url.replace(/\/+$/, ''))
  pushStr(row.bucket ?? '')
  pushStr(row.space ?? '')
  pushStr(row.aad_domain ?? '')
  h.update(Buffer.from([row.encrypted ? 1 : 0]))
  const routes = row.routes_json
    ? (JSON.parse(row.routes_json) as Array<Record<string, unknown>>)
    : []
  const roostRoutes = routes.filter(
    (r) => r.kind === 'roost_stream' || r.kind === 'RoostStream' || r.kind === 4
  )
  pushStr(JSON.stringify(roostRoutes))
  return h.digest().subarray(0, 16)
}

function alignSeededRoostRemoteId(
  dbPath: string,
  desktopBaseUrl: string
): { aligned: boolean; reason?: string; updatedRows?: number } {
  const db = new DatabaseSync(dbPath)
  try {
    const row = db
      .prepare(
        'SELECT remote_id, base_url, bucket, space, aad_domain, encrypted, routes_json FROM v2_remotes LIMIT 1'
      )
      .get() as
      | {
          remote_id: string
          base_url: string
          bucket: string | null
          space: string | null
          aad_domain: string | null
          encrypted: number
          routes_json: string | null
        }
      | undefined
    if (!row) return { aligned: false, reason: 'no v2_remotes row' }
    const oldId = computeRoostRemoteId(row)
    const newId = computeRoostRemoteId({ ...row, base_url: desktopBaseUrl })
    if (oldId.equals(newId)) return { aligned: true, updatedRows: 0 }
    const sample = db
      .prepare(
        "SELECT substr(k, 2, 16) as rid FROM v2_roost_kv WHERE space = 'rsync_work' AND substr(k, 1, 1) = X'0A' LIMIT 1"
      )
      .get() as { rid?: Uint8Array } | undefined
    if (!sample?.rid) return { aligned: false, reason: 'no 0x0A cursor row' }
    const actualOld = Buffer.from(sample.rid)
    if (!actualOld.equals(oldId)) {
      return {
        aligned: false,
        reason: `computed oldId ${oldId.toString('hex')} != actual ${actualOld.toString('hex')}`
      }
    }
    const upd = db.prepare(
      "UPDATE v2_roost_kv SET k = CAST(substr(k, 1, 1) || ? || substr(k, 18) AS BLOB) WHERE space IN ('rsync_work', 'rsync_cov') AND substr(k, 2, 16) = ?"
    )
    db.exec('BEGIN')
    const info = upd.run(newId, oldId)
    db.exec('COMMIT')
    return { aligned: true, updatedRows: Number(info.changes) }
  } finally {
    db.close()
  }
}

function measureRoostKvDistinctSpace(dbPath: string, evictCacheFirst: boolean) {
  const sidecars = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
  const eviction = evictCacheFirst ? dropOsFileCache(sidecars) : null
  const db = new DatabaseSync(dbPath)
  try {
    const fileBytes = statSync(dbPath).size
    const walBytes = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0
    const pageCount = (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count
    const pageSize = (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size
    const roomsByKind = db
      .prepare(
        'SELECT room_kind, COUNT(*) as c FROM v2_rooms GROUP BY room_kind ORDER BY room_kind'
      )
      .all() as Array<{ room_kind: number; c: number }>
    const snapCount = (
      db.prepare('SELECT COUNT(*) as c FROM v2_room_snapshots').get() as { c: number }
    ).c
    const oplogCount = (
      db.prepare('SELECT COUNT(*) as c FROM v2_room_oplog').get() as { c: number }
    ).c

    const distinctPlan = db
      .prepare('EXPLAIN QUERY PLAN SELECT DISTINCT space FROM v2_roost_kv ORDER BY space ASC')
      .all()
    const skipScanSql = `
      WITH RECURSIVE s(sp) AS (
        SELECT MIN(space) FROM v2_roost_kv
        UNION ALL
        SELECT (SELECT space FROM v2_roost_kv WHERE space > s.sp ORDER BY space ASC LIMIT 1)
        FROM s WHERE s.sp IS NOT NULL
      ) SELECT sp FROM s WHERE sp IS NOT NULL
    `
    const skipScanPlan = db.prepare(`EXPLAIN QUERY PLAN ${skipScanSql}`).all()

    const kvRowCount = (db.prepare('SELECT COUNT(*) as c FROM v2_roost_kv').get() as { c: number })
      .c
    const kvBytes = (
      db
        .prepare('SELECT COALESCE(SUM(length(space)+length(k)+length(v)), 0) as b FROM v2_roost_kv')
        .get() as {
        b: number
      }
    ).b
    const spaceBreakdown = db
      .prepare(`
        SELECT
          CASE
            WHEN space = 'rsync_work' THEN 'rsync_work'
            WHEN space LIKE '%:%:%' THEN substr(space, instr(substr(space, instr(space, ':') + 1), ':') + instr(space, ':') + 1)
            ELSE space
          END as suffix,
          COUNT(*) as rows,
          SUM(length(v)) as val_bytes
        FROM v2_roost_kv
        GROUP BY suffix
        ORDER BY val_bytes DESC
        LIMIT 15
      `)
      .all()

    const distinctMs: number[] = []
    let distinctSpaces = 0
    for (let i = 0; i < SAMPLES; i += 1) {
      if (evictCacheFirst) dropOsFileCache(sidecars)
      const t0 = performance.now()
      const rows = db.prepare('SELECT DISTINCT space FROM v2_roost_kv ORDER BY space ASC').all()
      distinctMs.push(Math.round(performance.now() - t0))
      distinctSpaces = rows.length
    }

    const skipMs: number[] = []
    let skipSpaces = 0
    for (let i = 0; i < SAMPLES; i += 1) {
      if (evictCacheFirst) dropOsFileCache(sidecars)
      const t0 = performance.now()
      const rows = db.prepare(skipScanSql).all()
      skipMs.push(Math.round(performance.now() - t0))
      skipSpaces = rows.length
    }

    return {
      evictCacheFirst,
      eviction,
      fileBytes,
      walBytes,
      pageCount,
      pageSize,
      roomsByKind,
      snapCount,
      oplogCount,
      kvRowCount,
      kvBytes,
      spaceBreakdown,
      distinctSpaces,
      skipSpaces,
      distinctPlan,
      skipScanPlan,
      distinctMs: summarize(distinctMs),
      skipScanMs: summarize(skipMs)
    }
  } finally {
    db.close()
  }
}

test('large real workspace benchmark: 2000 content-rich sessions (1000 roost + 1000 loro), ~1 GB DB', async () => {
  test.setTimeout(30 * 60_000)

  await import('../scripts/node-test-ts-resolve.mjs')
  const {
    BURIED_LORO_TITLE,
    BURIED_ROOST_TITLE,
    LARGE_SESSION_ID,
    nsDbPathForWorkspace,
    seedLargeRealWorkspace
  } = await import('./large-real-workspace-seed.mts')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox, readDaemonInfo } =
    await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
  const { Flock, LoroDoc } = await import('../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
  const streamsLoro = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/loro.js')

  // Pick a random high port outside Chromium's unsafe-port list.
  const { createServer } = await import('node:net')
  const unsafePorts = new Set([6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080])
  const pickSafePort = async () => {
    for (let i = 0; i < 20; i += 1) {
      const p = await new Promise<number>((res, rej) => {
        const srv = createServer()
        srv.once('error', rej)
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address()
          const port = typeof addr === 'object' && addr ? addr.port : 0
          srv.close(() => res(port))
        })
      })
      if (p > 10080 && p < 65000 && !unsafePorts.has(p)) return p
    }
    return 0
  }
  const server = await startMobileSelfhostServer({
    port: await pickSafePort(),
    httpOnly: true,
    publicUrl: '',
    startDaemon: true,
    enableDaemonStreamsWs: true,
    seedE2ee: false,
    rustBin: rustCliBin,
    scriptedAcpBin
  })
  const {
    convexUrl: url,
    workspaceId,
    workspaceSlug,
    testAccount: { email, password },
    daemonPid
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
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
    JSON.stringify({ completed: true }, null, 2),
    'utf8'
  )

  const sendTraceEvents: Array<{ t: number; method: string; url: string; port: number }> = []
  let activeSendWallStart: number | null = null
  const riverrunPort = Number(new URL(server.riverrunOrigin).port)
  const internalPort = Number(new URL(url).port)
  const requests = channel('http.server.request.start')
  const observe = (event: unknown) => {
    const { request, response } = event as { request: IncomingMessage; response: ServerResponse }
    const localPort = request.socket.localPort ?? 0
    if (
      activeSendWallStart !== null &&
      (localPort === internalPort || localPort === riverrunPort)
    ) {
      const reqUrl = request.url ?? ''
      if (!reqUrl.includes('/health') && !reqUrl.includes('/metrics')) {
        sendTraceEvents.push({
          t: Date.now() - activeSendWallStart,
          method: request.method ?? '?',
          url: reqUrl.slice(0, 140),
          port: localPort
        })
      }
    }
    if (localPort !== internalPort) return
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
  box.own(async () => requests.unsubscribe(observe))

  let app: ElectronApplication | undefined
  let page: Page | undefined
  const report: Record<string, unknown> = {
    meta: {
      totalSessions: TOTAL_SESSIONS,
      largeMessageCount: LARGE_MESSAGE_COUNT,
      toolPayloadBytes: TOOL_PAYLOAD_BYTES,
      samples: SAMPLES,
      workspaceId,
      appServerBin,
      loadAvgStart: readFileSync('/proc/loadavg', 'utf8').trim()
    }
  }

  const launchDesktop = async (opts: {
    signIn: boolean
  }): Promise<{ coldStartMs: number; sidebarMs: number }> => {
    const localHostPort = await pickSafePort()
    const env = box.env({
      HOME: homeDir,
      XDG_STATE_HOME: xdgStateDir,
      LODY_PLATFORM: 'cloud',
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_E2E: '1',
      LODY_E2E_SHOW_WINDOW: '1',
      ...resolveLocalCliHostEnv(),
      LODY_E2E_SELFHOST_URL: url,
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
    const t0 = performance.now()
    app = await electron.launch({
      executablePath,
      cwd: electronDir,
      args: [
        ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
          ? ['--no-sandbox', '--disable-dev-shm-usage']
          : []),
        mainEntry,
        `--user-data-dir=${profileDir}`,
        '--lang=en-US',
        '--disable-background-networking',
        '--no-proxy-server',
        '--use-mock-keychain',
        '--enable-precise-memory-info',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ],
      env,
      timeout: 90000
    })
    page = await app.firstWindow({ timeout: 60000 })
    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 45000 })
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
    if (opts.signIn) {
      await page.evaluate(
        ({ email, password }) =>
          (
            window as unknown as {
              ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
            }
          ).ipc.invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true }),
        { email, password }
      )
      await page.evaluate(
        (wsId) =>
          (
            window as unknown as {
              ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
            }
          ).ipc.invoke('auth.setActive', { organizationId: wsId }),
        workspaceId
      )
      await page.evaluate(() => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', 'true')
      })
      await page.reload()
    }
    try {
      await page.waitForFunction(
        () =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
            }
          ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
        undefined,
        { timeout: 120000 }
      )
    } catch (err) {
      const trace = await readDaemonTrace(dataDir)
      console.log(`[real-bench] LAUNCH TIMEOUT! daemonTraceLines=${trace.length}`)
      console.log('[real-bench] daemonTraceTail:', trace.slice(-40).join('\n'))
      const appServerPids = findPidsMatching('lody-app-server', dataDir)
      for (const pid of appServerPids) {
        console.log(
          `[real-bench] appServer pid=${pid} cpuTicks=${readProcCpuTicks(pid)} rssKb=${readProcRssKb(pid)}`
        )
      }
      const logDir = join(dataDir, 'logs')
      if (existsSync(logDir)) {
        for (const f of readdirSync(logDir)
          .filter((n) => n.endsWith('.log'))
          .sort()
          .slice(-1)) {
          const text = await readFile(join(logDir, f), 'utf8').catch(() => '')
          console.log(`[real-bench] logTail(${f}):`, text.split('\n').slice(-40).join('\n'))
        }
      }
      throw err
    }
    await page.evaluate(
      (path) =>
        (
          window as unknown as { __LODY_E2E_BRIDGE__: { navigate: (p: string) => unknown } }
        ).__LODY_E2E_BRIDGE__.navigate(path),
      `/${workspaceSlug}/chat`
    )
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 90000 })
    const coldStartMs = Math.round(performance.now() - t0)
    const tSidebar = performance.now()
    await expect(page.getByText(/Real (Roost|Loro) Session|Scale Large Roost/).first()).toBeVisible(
      {
        timeout: 60000
      }
    )
    const sidebarMs = Math.round(performance.now() - tSidebar)
    return { coldStartMs, sidebarMs }
  }

  try {
    // --- 1. Seed 2,000 real content sessions ---
    const seedStart = performance.now()
    const largeImg = await uploadSyntheticImage(
      url,
      server.cliToken,
      workspaceId,
      LARGE_SESSION_ID,
      'large.png'
    )
    const seeded = await seedLargeRealWorkspace({
      server,
      readDaemonInfo,
      Flock,
      LoroDoc,
      streamsFlock,
      streamsLoro,
      streamsSnapshotCodec,
      largeImg,
      options: {
        totalSessions: TOTAL_SESSIONS,
        largeMessageCount: LARGE_MESSAGE_COUNT,
        toolPayloadBytes: TOOL_PAYLOAD_BYTES
      }
    })
    const seedDurationMs = Math.round(performance.now() - seedStart)
    const daemonNsDb = nsDbPathForWorkspace(server.dataDir, workspaceId)
    const desktopNsDb = nsDbPathForWorkspace(dataDir, workspaceId)
    const serverRoot = dirname(server.dataDir)
    const riverrunDbBytes = existsSync(join(serverRoot, 'riverrun.sqlite'))
      ? statSync(join(serverRoot, 'riverrun.sqlite')).size
      : -1
    console.log(
      `[real-bench] seed done in ${seedDurationMs}ms approxRawMB=${Math.round(seeded.approxRawBytes / (1024 * 1024))} daemonNsExists=${existsSync(daemonNsDb)} riverrunDbBytes=${riverrunDbBytes}`
    )

    // Snapshot daemon's genuine loro-repo-engine namespace DB (which holds all 1,000 Roost rooms
    // written via copy_history) into desktop dataDir before first desktop launch so all 1,000
    // Roost rooms are already locally opened on disk without re-downloading over localhost.
    await mkdir(join(dataDir, 'loro', 'namespaces'), { recursive: true })
    if (existsSync(daemonNsDb)) {
      const srcDb = new DatabaseSync(daemonNsDb)
      try {
        srcDb.exec('PRAGMA wal_checkpoint(PASSIVE)')
        srcDb.exec(`VACUUM INTO '${desktopNsDb.replaceAll("'", "''")}'`)
      } finally {
        srcDb.close()
      }
      // Align rsync_work/rsync_cov 16-byte remote_id prefix to desktop's base_url (convexUrl) so
      // steady-state desktop launch reflects a normal user machine instead of re-discovering
      // remoteDaemon's separate proxy URL. Delete v2_remotes so desktop runs ConfigureRemote cleanly.
      const alignResult = alignSeededRoostRemoteId(desktopNsDb, url)
      console.log('[real-bench] alignSeededRoostRemoteId:', JSON.stringify(alignResult))
      const dstDb = new DatabaseSync(desktopNsDb)
      try {
        const ins = dstDb.prepare(
          'INSERT OR IGNORE INTO v2_rooms (room_kind, room_id, encryption, head_tx_id, compacted_through_tx) VALUES (1, ?, 0, 0, 0)'
        )
        dstDb.exec('BEGIN')
        for (const sid of seeded.loroSessionIds) {
          ins.run(`${workspaceId}:s:${sid}`)
        }
        dstDb.exec('COMMIT')
        dstDb.exec('DELETE FROM v2_remotes')
      } finally {
        dstDb.close()
      }
    }

    // Also delete daemon's global rsync_work/rsync_cov? No — leave genuine engine state intact,
    // just record the exact split (body vs rsync_work vs snapshots) so the report is transparent.
    if (existsSync(desktopNsDb)) {
      const tmp = new DatabaseSync(desktopNsDb)
      const breakdown = tmp
        .prepare(`
        SELECT
          CASE
            WHEN space = 'rsync_work' THEN 'rsync_work'
            WHEN space LIKE '%:%:%' THEN substr(space, instr(substr(space, instr(space, ':') + 1), ':') + instr(space, ':') + 1)
            ELSE space
          END as suffix,
          COUNT(*) as rows,
          SUM(length(v)) as val_bytes
        FROM v2_roost_kv
        GROUP BY suffix
        ORDER BY val_bytes DESC
        LIMIT 12
      `)
        .all()
      tmp.close()
      console.log('[real-bench] post-seed v2_roost_kv breakdown:', JSON.stringify(breakdown))
    }

    // Save reusable copy of the seeded desktop DB if requested.
    const saveDir = process.env.LODY_REAL_SCALE_SAVE_DB?.trim()
    if (saveDir && existsSync(desktopNsDb)) {
      await mkdir(saveDir, { recursive: true })
      const copyOut = join(saveDir, 'desktop-ns.sqlite3')
      execFileSync('cp', ['-f', desktopNsDb, copyOut])
      await writeFile(
        join(saveDir, 'seed-meta.json'),
        JSON.stringify({ seeded, createdAt: new Date().toISOString() }, null, 2),
        'utf8'
      )
      console.log(`[real-bench] saved reusable DB to ${copyOut}`)
    }

    // Measure v2_roost_kv SELECT DISTINCT space vs skip-scan right on the freshly seeded ~1 GB DB
    // (before launchDesktop, so we always capture both warm and cold numbers even if startup stalls).
    if (existsSync(desktopNsDb)) {
      report.roostKvPostSeedWarm = measureRoostKvDistinctSpace(desktopNsDb, false)
      report.roostKvPostSeedCold = measureRoostKvDistinctSpace(desktopNsDb, true)
      console.log('[real-bench] roostKvPostSeedWarm:', JSON.stringify(report.roostKvPostSeedWarm))
      console.log('[real-bench] roostKvPostSeedCold:', JSON.stringify(report.roostKvPostSeedCold))
    }

    report.seed = {
      durationMs: seedDurationMs,
      totalSessions: seeded.totalSessions,
      roostCount: seeded.roostSessionIds.length,
      loroCount: seeded.loroSessionIds.length,
      totalRounds: seeded.totalRounds,
      totalMessages: seeded.totalMessages,
      approxRawMB: Math.round(seeded.approxRawBytes / (1024 * 1024)),
      desktopNsDbBytesAfterSeed: existsSync(desktopNsDb) ? statSync(desktopNsDb).size : -1,
      daemonNsDbBytesAfterSeed: existsSync(daemonNsDb) ? statSync(daemonNsDb).size : -1,
      riverrunDbBytes
    }
    console.log('[real-bench] seed summary:', JSON.stringify(report.seed))

    // --- 2. Initial launch + auth + let initial sync pull Loro rooms ---
    const firstLaunch = await launchDesktop({ signIn: true })
    console.log('[real-bench] first launch:', JSON.stringify(firstLaunch))
    if (existsSync(daemonNsDb) && existsSync(desktopNsDb)) {
      const d1 = new DatabaseSync(daemonNsDb)
      const d2 = new DatabaseSync(desktopNsDb)
      console.log(
        '[real-bench] daemon v2_remotes:',
        JSON.stringify(
          d1
            .prepare(
              'SELECT remote_id, base_url, bucket, space, aad_domain, encrypted FROM v2_remotes'
            )
            .all()
        )
      )
      console.log(
        '[real-bench] desktop v2_remotes:',
        JSON.stringify(
          d2
            .prepare(
              'SELECT remote_id, base_url, bucket, space, aad_domain, encrypted FROM v2_remotes'
            )
            .all()
        )
      )
      console.log(
        '[real-bench] desktop rsync_work rids:',
        JSON.stringify(
          d2
            .prepare(
              "SELECT hex(substr(k,2,16)) as rid, COUNT(*) as c FROM v2_roost_kv WHERE space='rsync_work' AND substr(k,1,1)=X'0A' GROUP BY rid"
            )
            .all()
        )
      )
      d1.close()
      d2.close()
    }

    // Wait briefly for initial sync, then measure switching to a few Roost and Loro sessions.
    await page!.waitForTimeout(3000)

    // --- 3. Measure session switching (5 samples alternating online non-archived Roost/Loro + large 10k Roost) ---
    const isActivePrimary = (prefix: string, id: string) => {
      const m = new RegExp(`${prefix}(\\d+)$`).exec(id)
      if (!m) return false
      const idx = Number(m[1])
      return idx % 3 === 0 && idx % 10 !== 0
    }
    const nonArchivedRoost = seeded.roostSessionIds.filter(
      (id) => id !== LARGE_SESSION_ID && isActivePrimary('scale-r-', id)
    )
    const nonArchivedLoro = seeded.loroSessionIds.filter((id) => isActivePrimary('scale-l-', id))
    const roostTargets = [
      LARGE_SESSION_ID,
      nonArchivedRoost[0]!,
      nonArchivedRoost[Math.floor(nonArchivedRoost.length / 3)]!,
      nonArchivedRoost[Math.floor((nonArchivedRoost.length * 2) / 3)]!,
      nonArchivedRoost.at(-1)!
    ].filter(Boolean)
    const loroTargets = [
      nonArchivedLoro[0]!,
      nonArchivedLoro[Math.floor(nonArchivedLoro.length / 4)]!,
      nonArchivedLoro[Math.floor(nonArchivedLoro.length / 2)]!,
      nonArchivedLoro[Math.floor((nonArchivedLoro.length * 3) / 4)]!,
      nonArchivedLoro.at(-1)!
    ].filter(Boolean)
    const switchRoostMs: number[] = []
    const switchLoroMs: number[] = []
    for (let i = 0; i < SAMPLES; i += 1) {
      const rSid = roostTargets[i % roostTargets.length]!
      const tR = performance.now()
      await navigateToSession(page!, workspaceSlug, rSid)
      await expect(page!.locator('[data-conversation-scroll-engine]')).toBeVisible({
        timeout: 60000
      })
      await expect(page!.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 60000 })
      if (rSid === LARGE_SESSION_ID) {
        await expect(
          page!
            .locator('[data-conversation-scroll-engine]')
            .getByText(
              `Scale assistant reply #${String(LARGE_MESSAGE_COUNT - 1).padStart(5, '0')}`,
              {
                exact: false
              }
            )
            .first()
        ).toBeVisible({ timeout: 60000 })
      } else {
        await expect(
          page!
            .locator('[data-conversation-scroll-engine]')
            .getByText('Analysis for', { exact: false })
            .first()
        ).toBeVisible({ timeout: 60000 })
      }
      switchRoostMs.push(Math.round(performance.now() - tR))

      const lSid = loroTargets[i % loroTargets.length]!
      const tL = performance.now()
      await navigateToSession(page!, workspaceSlug, lSid)
      try {
        await expect(page!.locator('[data-conversation-scroll-engine]')).toBeVisible({
          timeout: 20000
        })
        await expect(page!.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
        await expect(
          page!
            .locator('[data-conversation-scroll-engine]')
            .getByText('Analysis for', { exact: false })
            .first()
        ).toBeVisible({ timeout: 20000 })
      } catch (err) {
        const body = await page!
          .evaluate(() => document.body.innerText.slice(0, 600))
          .catch(() => '')
        console.log(
          `[real-bench] LORO SWITCH FAIL sid=${lSid} url=${page!.url()} body=${JSON.stringify(body)}`
        )
        throw err
      }
      switchLoroMs.push(Math.round(performance.now() - tL))
    }
    report.switchRoostMs = summarize(switchRoostMs)
    report.switchLoroMs = summarize(switchLoroMs)
    console.log('[real-bench] switchRoostMs:', JSON.stringify(report.switchRoostMs))
    console.log('[real-bench] switchLoroMs:', JSON.stringify(report.switchLoroMs))

    // --- 4. Scroll / load older messages in 10k Roost session (5 samples) ---
    await navigateToSession(page!, workspaceSlug, LARGE_SESSION_ID)
    const viewport = page!.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport
        .getByText(`Scale assistant reply #${String(LARGE_MESSAGE_COUNT - 1).padStart(5, '0')}`, {
          exact: false
        })
        .first()
    ).toBeVisible({ timeout: 60000 })
    const scrollOlderMs: number[] = []
    const vpBox = await viewport.boundingBox()
    for (let i = 0; i < SAMPLES; i += 1) {
      const beforeMin = await page!.evaluate(() => {
        const text = document.querySelector('[data-conversation-scroll-engine]')?.textContent ?? ''
        const nums = [...text.matchAll(/#(\d{5})\b/g)].map((m) => Number(m[1]))
        return nums.length > 0 ? Math.min(...nums) : null
      })
      const t0 = performance.now()
      if (vpBox) {
        await page!.mouse.move(vpBox.x + vpBox.width / 2, vpBox.y + vpBox.height / 2)
        await page!.mouse.wheel(0, -3200)
      }
      await expect
        .poll(
          async () =>
            page!.evaluate(() => {
              const text =
                document.querySelector('[data-conversation-scroll-engine]')?.textContent ?? ''
              const nums = [...text.matchAll(/#(\d{5})\b/g)].map((m) => Number(m[1]))
              return nums.length > 0 ? Math.min(...nums) : null
            }),
          { timeout: 30000, intervals: [50, 100, 200] }
        )
        .not.toBe(beforeMin)
      scrollOlderMs.push(Math.round(performance.now() - t0))
    }
    report.scrollOlderMs = summarize(scrollOlderMs)
    console.log('[real-bench] scrollOlderMs:', JSON.stringify(report.scrollOlderMs))

    // --- 5. Send + input/submit + first reply chunk (5 samples in 10k Roost) ---
    const sendBubbleMs: number[] = []
    const sendSubmitMs: number[] = []
    const firstReplyMs: number[] = []
    const firstReplyBreakdowns: Array<Record<string, unknown>> = []
    const parseIsoRel = (line: string, startWallMs: number) => {
      try {
        const rec = JSON.parse(line) as {
          timestamp?: string
          ts?: string
          target?: string
          message?: string
          method?: string
          duration_ms?: number
          fields?: { method?: string; duration_ms?: number; elapsed_ms?: number }
        }
        const rawTs = rec.timestamp ?? rec.ts
        const t = typeof rawTs === 'string' ? Date.parse(rawTs) - startWallMs : null
        const fields = rec.fields ?? {}
        const method =
          typeof rec.method === 'string'
            ? rec.method
            : typeof fields.method === 'string'
              ? fields.method
              : undefined
        const durationMs =
          typeof rec.duration_ms === 'number'
            ? rec.duration_ms
            : typeof fields.duration_ms === 'number'
              ? fields.duration_ms
              : typeof fields.elapsed_ms === 'number'
                ? fields.elapsed_ms
                : undefined
        return { t, target: rec.target, message: rec.message, method, durationMs }
      } catch {
        return null
      }
    }
    const readAcpLines = async () =>
      existsSync(server.acpEventLogPath)
        ? (await readFile(server.acpEventLogPath, 'utf8').catch(() => ''))
            .split('\n')
            .filter(Boolean)
        : []
    const sendOne = async (tag: string) => {
      const composer = page!.locator(COMPOSER_SELECTOR).first()
      const sendButton = page!.getByTestId('composer-send')
      const stopButton = page!.getByTestId('composer-stop')
      const traceBefore = (await readDaemonTrace(dataDir)).length
      const remoteTraceBefore = (await readDaemonTrace(server.dataDir)).length
      const acpBefore = (await readAcpLines()).length
      const token = `${tag}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await composer.fill(`[MARK:${token}]`)
      await expect(sendButton).toBeEnabled({ timeout: 20000 })
      sendTraceEvents.length = 0
      const clickWallMs = Date.now()
      activeSendWallStart = clickWallMs
      const clickAt = performance.now()
      let bubble = -1
      let reply = -1
      let stopHidden = -1
      try {
        await sendButton.click()
        await expect(viewport.getByText(`[MARK:${token}]`, { exact: false }).first()).toBeVisible({
          timeout: 30000
        })
        bubble = Math.round(performance.now() - clickAt)
        await expect(
          viewport.getByText(`Echo: [MARK:${token}]`, { exact: false }).first()
        ).toBeVisible({
          timeout: 60000
        })
        reply = Math.round(performance.now() - clickAt)
        await expect(stopButton).toBeHidden({ timeout: 30000 })
        stopHidden = Math.round(performance.now() - clickAt)
      } finally {
        activeSendWallStart = null
      }
      const sendTrace = (await readDaemonTrace(dataDir)).slice(traceBefore)
      const remoteTrace = (await readDaemonTrace(server.dataDir)).slice(remoteTraceBefore)
      const acpDelta = (await readAcpLines()).slice(acpBefore)
      const submits = parseRpcCompleted(sendTrace).filter(
        (e) => e.method === 'input/submit' && e.durationMs !== null
      )
      const submit = submits.length > 0 ? Math.max(...submits.map((r) => r.durationMs!)) : -1
      const parsedDesktop = sendTrace
        .map((l) => parseIsoRel(l, clickWallMs))
        .filter((e): e is NonNullable<typeof e> => e !== null)
      const submitEvent = parsedDesktop.find((e) => e.method === 'input/submit')
      const interestingDesktop = parsedDesktop
        .filter(
          (e) =>
            e.method === 'input/submit' ||
            e.target?.includes('roost') ||
            e.target?.includes('loro_repo') ||
            (e.durationMs ?? 0) >= 20
        )
        .slice(0, 30)
      const interestingRemote = remoteTrace
        .map((l) => parseIsoRel(l, clickWallMs))
        .filter((e): e is NonNullable<typeof e> => e !== null)
        .slice(0, 30)
      const breakdown = {
        tag,
        bubbleMs: bubble,
        submitDurationMs: submit,
        submitReturnRelMs: submitEvent?.t ?? null,
        replyVisibleMs: reply,
        stopHiddenMs: stopHidden,
        scriptedAcpFixedDelayMs: 0,
        httpEventCount: sendTraceEvents.length,
        httpEvents: sendTraceEvents.slice(0, 40),
        desktopTraceCount: sendTrace.length,
        desktopEvents: interestingDesktop,
        remoteTraceCount: remoteTrace.length,
        remoteEvents: interestingRemote,
        acpEvents: acpDelta.slice(0, 10)
      }
      return { bubble, submit, reply, breakdown }
    }
    await sendOne('warmup')
    for (let i = 0; i < SAMPLES; i += 1) {
      try {
        const r = await sendOne(`real-${i}`)
        console.log(
          `[real-bench] send[${i}]:`,
          JSON.stringify({ bubble: r.bubble, submit: r.submit, reply: r.reply })
        )
        console.log(`[real-bench] send[${i}] breakdown:`, JSON.stringify(r.breakdown))
        sendBubbleMs.push(r.bubble)
        sendSubmitMs.push(r.submit)
        firstReplyMs.push(r.reply)
        firstReplyBreakdowns.push(r.breakdown)
      } catch (err) {
        const tail = (await readDaemonTrace(dataDir)).slice(-20)
        console.log(
          `[real-bench] send[${i}] FAIL:`,
          err instanceof Error ? err.message : String(err)
        )
        console.log(`[real-bench] send[${i}] daemonTraceTail:`, tail.join('\n'))
        throw err
      }
    }
    report.sendBubbleMs = summarize(sendBubbleMs)
    report.sendSubmitMs = summarize(sendSubmitMs)
    report.firstReplyMs = summarize(firstReplyMs)
    report.firstReplyBreakdowns = firstReplyBreakdowns
    report.scriptedAcpFixedDelayMs = 0
    console.log(
      '[real-bench] send:',
      JSON.stringify({
        bubble: report.sendBubbleMs,
        submit: report.sendSubmitMs,
        firstReply: report.firstReplyMs
      })
    )

    // --- 6. Sidebar search (5 samples alternating buried Roost & buried Loro titles) ---
    const sidebarSearchMs: number[] = []
    for (let i = 0; i < SAMPLES; i += 1) {
      const needle = i % 2 === 0 ? BURIED_ROOST_TITLE : BURIED_LORO_TITLE
      const t0 = performance.now()
      const searchBtn = page!
        .getByRole('button', { name: /^Search$/i })
        .or(page!.getByText('Search', { exact: true }))
        .first()
      await searchBtn.click()
      const searchInput = page!
        .locator(
          'input[placeholder*="Search" i], input[aria-label*="Search" i], [role="dialog"] input, input[type="search"]'
        )
        .first()
      await searchInput.fill(needle)
      await expect(page!.getByText(needle, { exact: false }).first()).toBeVisible({
        timeout: 30000
      })
      sidebarSearchMs.push(Math.round(performance.now() - t0))
      await page!.keyboard.press('Escape')
      await page!.waitForTimeout(100)
    }
    report.sidebarSearchMs = summarize(sidebarSearchMs)
    console.log('[real-bench] sidebarSearchMs:', JSON.stringify(report.sidebarSearchMs))

    // --- 7. Full-text search in CommandPalette (5 samples across Roost & Loro needles) ---
    const ftsStart = performance.now()
    const searchBtn = page!
      .getByRole('button', { name: /^Search$/i })
      .or(page!.getByText('Search', { exact: true }))
      .first()
    await searchBtn.click()
    const ftsInput = page!
      .locator(
        'input[placeholder*="Search" i], input[aria-label*="Search" i], [role="dialog"] input, input[type="search"]'
      )
      .first()
    const coverage = page!.getByTestId('conversation-search-coverage')
    let initialCoverage = ''
    if (
      await coverage
        .waitFor({ state: 'visible', timeout: 5000 })
        .then(() => true)
        .catch(() => false)
    ) {
      initialCoverage = (await coverage.textContent()) ?? ''
      console.log('[real-bench] initial search coverage:', initialCoverage)
    }
    const coverageProgression: string[] = []
    let ftsInitialHit = false
    await ftsInput.fill(seeded.searchNeedles.roostRecentNeedle)
    const pollDeadline = performance.now() + 45_000
    while (performance.now() < pollDeadline) {
      const visible = await page!
        .getByTestId(`conversation-search-group-${seeded.searchNeedles.roostRecentId}`)
        .isVisible()
        .catch(() => false)
      const text = (await coverage.textContent().catch(() => '')) ?? ''
      if (coverageProgression.at(-1) !== text) {
        coverageProgression.push(text)
        console.log(
          `[real-bench] search progress (+${Math.round(performance.now() - ftsStart)}ms):`,
          text
        )
      }
      if (visible) {
        ftsInitialHit = true
        break
      }
      await page!.waitForTimeout(1000)
    }
    const ftsInitialWaitMs = Math.round(performance.now() - ftsStart)
    const settledCoverage = (await coverage.textContent().catch(() => '')) ?? ''
    console.log(
      `[real-bench] settled search (no re-type) hit=${ftsInitialHit} waitMs=${ftsInitialWaitMs} coverage=${settledCoverage}`
    )
    await page!.keyboard.press('Escape')
    await page!.waitForTimeout(150)

    const ftsQueries = [
      { id: seeded.searchNeedles.roostRecentId, q: seeded.searchNeedles.roostRecentNeedle },
      { id: seeded.searchNeedles.roostOldId, q: seeded.searchNeedles.roostOldNeedle },
      { id: seeded.searchNeedles.loroRecentId, q: seeded.searchNeedles.loroRecentNeedle },
      { id: seeded.searchNeedles.loroOldId, q: seeded.searchNeedles.loroOldNeedle },
      { id: seeded.searchNeedles.roostRecentId, q: seeded.searchNeedles.roostRecentNeedle }
    ]
    const fullTextSearchMs: number[] = []
    const fullTextHits: Array<{ q: string; hit: boolean; ms: number }> = []
    for (const fq of ftsQueries) {
      await searchBtn.click()
      const t0 = performance.now()
      await ftsInput.fill(fq.q)
      const hit = await page!
        .getByTestId(`conversation-search-group-${fq.id}`)
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
      const elapsed = Math.round(performance.now() - t0)
      fullTextSearchMs.push(elapsed)
      fullTextHits.push({ q: fq.q, hit, ms: elapsed })
      await page!.keyboard.press('Escape')
      await page!.waitForTimeout(100)
    }
    report.fullTextSearch = {
      initialWaitMs: ftsInitialWaitMs,
      initialHit: ftsInitialHit,
      initialCoverage,
      settledCoverage,
      coverageProgression,
      hits: fullTextHits,
      ms: summarize(fullTextSearchMs)
    }
    console.log('[real-bench] fullTextSearch:', JSON.stringify(report.fullTextSearch))

    // --- 8. Archive / rename / pin (5 samples on top visible sessions) ---
    const pinMs: number[] = []
    const renameMs: number[] = []
    const archiveMs: number[] = []
    await page!.evaluate(
      (path) =>
        (
          window as unknown as { __LODY_E2E_BRIDGE__: { navigate: (p: string) => unknown } }
        ).__LODY_E2E_BRIDGE__.navigate(path),
      `/${workspaceSlug}/chat`
    )
    let currentTitle = 'Scale Large Roost 10k'
    for (let i = 0; i < SAMPLES; i += 1) {
      const row = page!.getByText(currentTitle, { exact: false }).first()
      await row.scrollIntoViewIfNeeded().catch(() => undefined)
      await row.click({ button: 'right' })
      const pinItem = page!
        .getByRole('menuitem', { name: /Pin Session|Unpin Session|^Pin$|^Unpin$/i })
        .first()
      if (
        await pinItem
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false)
      ) {
        const t0 = performance.now()
        await pinItem.click()
        await page!.waitForTimeout(120)
        pinMs.push(Math.round(performance.now() - t0))
      } else {
        await page!.keyboard.press('Escape')
      }
      await row.scrollIntoViewIfNeeded().catch(() => undefined)
      await row.click({ button: 'right' })
      const renameItem = page!.getByRole('menuitem', { name: /^Rename$/i }).first()
      if (
        await renameItem
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false)
      ) {
        await renameItem.click()
        const input = page!
          .locator('[role="dialog"] textarea, [role="dialog"] input, input[type="text"]')
          .first()
        const nextTitle = `Renamed-${i}`
        if (
          await input
            .waitFor({ state: 'visible', timeout: 5000 })
            .then(() => true)
            .catch(() => false)
        ) {
          await input.fill(nextTitle)
          const t0 = performance.now()
          await input.press('Enter')
          await expect(page!.getByText(nextTitle, { exact: false }).first()).toBeVisible({
            timeout: 15000
          })
          renameMs.push(Math.round(performance.now() - t0))
          currentTitle = nextTitle
          await page!.waitForTimeout(100)
        } else {
          await page!.keyboard.press('Escape')
        }
      } else {
        await page!.keyboard.press('Escape')
      }
    }
    // Archive 5 non-pinned sessions
    for (let i = 0; i < SAMPLES; i += 1) {
      const targetRow = page!.getByText(/^Real (Roost|Loro) Session /).first()
      const label = (await targetRow.textContent())?.trim() ?? ''
      await targetRow.scrollIntoViewIfNeeded().catch(() => undefined)
      await targetRow.click({ button: 'right' })
      const archItem = page!.getByRole('menuitem', { name: /^Archive( Session)?$/i }).first()
      if (
        await archItem
          .waitFor({ state: 'visible', timeout: 3000 })
          .then(() => true)
          .catch(() => false)
      ) {
        const t0 = performance.now()
        await archItem.click()
        await expect(page!.getByText(label, { exact: true })).toHaveCount(0, { timeout: 15000 })
        archiveMs.push(Math.round(performance.now() - t0))
        await page!.waitForTimeout(100)
      } else {
        await page!.keyboard.press('Escape')
      }
    }
    report.pinMs = summarize(pinMs)
    report.renameMs = summarize(renameMs)
    report.archiveMs = summarize(archiveMs)
    console.log(
      '[real-bench] sessionOps:',
      JSON.stringify({ pin: report.pinMs, rename: report.renameMs, archive: report.archiveMs })
    )

    // --- 9. Idle CPU & RSS memory (15s quiet window) ---
    await page!.waitForTimeout(2000)
    const electronPid = app!.process().pid ?? -1
    const appServerPids = findPidsMatching('lody-app-server', dataDir)
    const appServerPid = appServerPids[0] ?? -1
    const ticksBeforeElectron = electronPid > 0 ? readProcCpuTicks(electronPid) : null
    const ticksBeforeServer = appServerPid > 0 ? readProcCpuTicks(appServerPid) : null
    const idleWallStart = performance.now()
    await page!.waitForTimeout(15_000)
    const idleWallSec = (performance.now() - idleWallStart) / 1000
    const ticksAfterElectron = electronPid > 0 ? readProcCpuTicks(electronPid) : null
    const ticksAfterServer = appServerPid > 0 ? readProcCpuTicks(appServerPid) : null
    const jsHeap = await page!.evaluate(() => {
      const mem = (
        performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }
      ).memory
      return mem ? { usedBytes: mem.usedJSHeapSize, totalBytes: mem.totalJSHeapSize } : null
    })
    report.idle = {
      windowSec: Number(idleWallSec.toFixed(1)),
      electronMainCpuPct:
        ticksBeforeElectron !== null && ticksAfterElectron !== null
          ? Number(
              (((ticksAfterElectron - ticksBeforeElectron) / 100 / idleWallSec) * 100).toFixed(2)
            )
          : null,
      appServerCpuPct:
        ticksBeforeServer !== null && ticksAfterServer !== null
          ? Number((((ticksAfterServer - ticksBeforeServer) / 100 / idleWallSec) * 100).toFixed(2))
          : null,
      electronMainRssMb:
        electronPid > 0 ? Math.round((readProcRssKb(electronPid) ?? 0) / 1024) : null,
      appServerRssMb:
        appServerPid > 0 ? Math.round((readProcRssKb(appServerPid) ?? 0) / 1024) : null,
      remoteDaemonRssMb: daemonPid ? Math.round((readProcRssKb(daemonPid) ?? 0) / 1024) : null,
      jsHeapUsedMb: jsHeap ? Math.round(jsHeap.usedBytes / (1024 * 1024)) : null
    }
    console.log('[real-bench] idle:', JSON.stringify(report.idle))

    // --- 10. Cold start: warm cache (5 samples) & cold DB cache (5 samples) ---
    await closeDesktopApp(app)
    app = undefined
    page = undefined

    // Direct v2_roost_kv measurement on the actual ~1 GB DB before relaunches
    if (existsSync(desktopNsDb)) {
      report.roostKvWarm = measureRoostKvDistinctSpace(desktopNsDb, false)
      report.roostKvCold = measureRoostKvDistinctSpace(desktopNsDb, true)
      console.log('[real-bench] roostKvWarm:', JSON.stringify(report.roostKvWarm))
      console.log('[real-bench] roostKvCold:', JSON.stringify(report.roostKvCold))
    }

    const coldStartWarmMs: number[] = []
    for (let i = 0; i < SAMPLES; i += 1) {
      const res = await launchDesktop({ signIn: false })
      coldStartWarmMs.push(res.coldStartMs)
      await closeDesktopApp(app)
      app = undefined
      page = undefined
    }
    report.coldStartWarmMs = summarize(coldStartWarmMs)
    console.log('[real-bench] coldStartWarmMs:', JSON.stringify(report.coldStartWarmMs))

    const coldStartColdCacheMs: number[] = []
    const searchDir = join(dataDir, 'native-repo', 'v1')
    for (let i = 0; i < SAMPLES; i += 1) {
      const targets = [
        desktopNsDb,
        `${desktopNsDb}-wal`,
        `${desktopNsDb}-shm`,
        ...(existsSync(searchDir) ? readdirSync(searchDir).map((f) => join(searchDir, f)) : [])
      ].filter((p) => existsSync(p))
      dropOsFileCache(targets)
      const res = await launchDesktop({ signIn: false })
      coldStartColdCacheMs.push(res.coldStartMs)
      await closeDesktopApp(app)
      app = undefined
      page = undefined
    }
    report.coldStartColdCacheMs = summarize(coldStartColdCacheMs)
    console.log('[real-bench] coldStartColdCacheMs:', JSON.stringify(report.coldStartColdCacheMs))

    // Dump slow RPCs (>200ms) from daemon trace across the entire run for bottleneck attribution.
    const fullTrace = await readDaemonTrace(dataDir)
    const completedRpcs = parseRpcCompleted(fullTrace)
    const slowRpcs = completedRpcs
      .filter((r) => (r.durationMs ?? 0) >= 200)
      .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
      .slice(0, 40)
    const rpcCounts: Record<string, number> = {}
    for (const r of completedRpcs) rpcCounts[r.method] = (rpcCounts[r.method] ?? 0) + 1
    report.daemonTraceSummary = {
      totalLines: fullTrace.length,
      totalCompleted: completedRpcs.length,
      slowRpcs,
      rpcCounts
    }
    console.log('[real-bench] daemonTraceSummary:', JSON.stringify(report.daemonTraceSummary))

    report.loadAvgEnd = readFileSync('/proc/loadavg', 'utf8').trim()
    const reportOut = process.env.LODY_REAL_SCALE_REPORT_PATH?.trim()
    if (reportOut) {
      await writeFile(reportOut, JSON.stringify(report, null, 2), 'utf8')
    }
    console.log('[real-bench] FINAL_REPORT:', JSON.stringify(report, null, 2))
  } finally {
    await closeDesktopApp(app)
    await box.close().catch(() => undefined)
  }
})
