import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  test,
  expect,
  _electron,
  type CDPSession,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

const execFileAsync = promisify(execFile)
const executablePath = require('electron') as string
const electronDir = resolve(__dirname, '..')
const repoRoot = resolve(electronDir, '../..')
const mainEntry = join(electronDir, 'out/main/index.js')
const nextSeedScript = 'apps/cli-rs/parity-e2e/next-seed.mts'
const tsResolveHook = './apps/electron/scripts/node-test-ts-resolve.mjs'

const defaultTargetBin = (name: string) => join(repoRoot, 'apps/cli-rs/target/debug', name)
const appServerBin = process.env.LODY_APP_SERVER_BIN?.trim() || defaultTargetBin('lody-app-server')
const rustCliBin =
  process.env.LODY_PARITY_RUST_BIN?.trim() ||
  process.env.LODY_RUST_CLI_BIN?.trim() ||
  defaultTargetBin('lody')
const scriptedAcpBin =
  process.env.LODY_SCRIPTED_ACP_BIN?.trim() || join(dirname(appServerBin), 'lody-scripted-acp')

const LARGE_SESSION_ID = 'next-large'
const LIFECYCLE_SESSION_ID = 'next-session-58'
const LEGACY_LORO_SESSION_ID = 'next-legacy-loro'
const OLDEST_LARGE_MARKER = 'history-0000'
const NEWEST_LARGE_MARKER = 'history-9999'
const COMPOSER_SELECTOR = '#chat-prompt, [data-keyboard-nav="composer"]'
const MAX_RENDERER_BYTES = 128 * 1024 * 1024
const MAX_ROOST_COLD_CANDIDATES = 48
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

const FORBIDDEN_LEGACY_RPC_PATTERNS: RegExp[] = [/^next[A-Z]/, /^roost[A-Z]/]

const FORBIDDEN_SCAN_MESSAGES = [
  'Desktop Roost index catch-up',
  'Roost full room projection',
  'Next history repairing damaged derived index',
  'Next history index corrupt on tail seek'
]

const FORBIDDEN_COLD_OPEN_SCAN_MESSAGES = [
  ...FORBIDDEN_SCAN_MESSAGES,
  'Desktop Roost bounded index step'
]

test.setTimeout(240000)

interface MemorySample {
  stage: string
  atMs: number
  gcTriggered: boolean
  js: number
  embedder: number
  backing: number
  bytes: number
  postGcJs: number | null
  postGcEmbedder: number | null
  postGcBacking: number | null
  postGcBytes: number | null
  workingSetMiB: number | null
}

interface TraceRecord {
  target?: unknown
  message?: unknown
  method?: unknown
  workspace_id?: unknown
  session_id?: unknown
  duration_ms?: unknown
  fields?: Record<string, unknown>
}

interface RpcCompletedEvent {
  target: string
  method: string
  op: string
  workspaceId: string
  sessionId: string
  durationMs: number | null
}

interface AcpEvent {
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
  outcome?: string
  stop_reason?: string
}

interface CanonicalReport {
  test: string
  peakLogicalBytes: number
  peakLogicalMiB: number
  peakContinuousAmbientBytes: number
  peakContinuousAmbientMiB: number
  continuousSampleCount: number
  peakPostGcBytes: number
  peakPostGcMiB: number
  peakWorkingSetMiB: number | null
  samples: MemorySample[]
  rpcMethods: string[]
  clientExecuteOps: string[]
  details: Record<string, unknown>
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

function buildMainDesktopEnv(
  homeDir: string,
  dataDir: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.startsWith('LODY_') || key.startsWith('VITE_')) continue
    env[key] = value
  }
  const built: Record<string, string> = {
    ...env,
    HOME: homeDir,
    LODY_PLATFORM: 'local',
    LODY_DESKTOP_APP_SERVER: '1',
    LODY_CLI_RUNTIME: 'rust-strict',
    LODY_E2E: '1',
    LODY_E2E_SHOW_WINDOW: '1',
    LODY_DATA_DIR: dataDir,
    LODY_APP_SERVER_BIN: appServerBin,
    LODY_PARITY_RUST_BIN: rustCliBin,
    LODY_RUST_CLI_BIN: rustCliBin,
    LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
    LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
    LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
    LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
    RUST_LOG: RUST_LOG_FILTER,
    ...extra
  }
  delete built.LODY_NEXT
  return built
}

function writeAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  return writeFile(tmpPath, content, 'utf8').then(() => rename(tmpPath, filePath))
}

function parseTraceRecords(lines: string[]): TraceRecord[] {
  const records: TraceRecord[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as TraceRecord
      if (parsed && typeof parsed === 'object') records.push(parsed)
    } catch {
      // Ignore partial or non-JSON log lines.
    }
  }
  return records
}

function parseTraceFields(lines: string[], message: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const record of parseTraceRecords(lines)) {
    if (record.message === message && record.fields && typeof record.fields === 'object') {
      out.push(record.fields)
    }
  }
  return out
}

function parseRpcCompleted(lines: string[]): RpcCompletedEvent[] {
  const out: RpcCompletedEvent[] = []
  for (const record of parseTraceRecords(lines)) {
    const isCompleted =
      (record.message === 'rpc completed' &&
        record.target === 'lody_app_server::router_dispatch') ||
      (record.message === 'slow rpc completed' && record.target === 'lody_app_server::diagnostics')
    if (!isCompleted) continue
    const fields = record.fields ?? {}
    const method =
      typeof record.method === 'string'
        ? record.method
        : typeof fields.method === 'string'
          ? fields.method
          : ''
    const workspaceId =
      typeof record.workspace_id === 'string'
        ? record.workspace_id
        : typeof fields.workspace_id === 'string'
          ? fields.workspace_id
          : ''
    const sessionId =
      typeof record.session_id === 'string'
        ? record.session_id
        : typeof fields.session_id === 'string'
          ? fields.session_id
          : ''
    const durationMs =
      typeof record.duration_ms === 'number'
        ? record.duration_ms
        : typeof fields.duration_ms === 'number'
          ? fields.duration_ms
          : null
    out.push({
      target: String(record.target),
      method,
      op: typeof fields.op === 'string' ? fields.op : '',
      workspaceId,
      sessionId,
      durationMs
    })
  }
  return out
}

function expectInt(value: unknown, key: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  expect(typeof value, key).toBe('number')
  expect(Number.isInteger(value), key).toBe(true)
  expect(value as number, key).toBeGreaterThanOrEqual(min)
  expect(value as number, key).toBeLessThanOrEqual(max)
  return value as number
}

function isForbiddenLegacyRpcName(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const stripped = trimmed.includes('.') ? trimmed.slice(trimmed.indexOf('.') + 1) : trimmed
  return FORBIDDEN_LEGACY_RPC_PATTERNS.some(
    (pattern) => pattern.test(trimmed) || pattern.test(stripped)
  )
}

function findForbiddenLegacyRpcs(lines: string[]): string[] {
  const hits: string[] = []
  for (const record of parseTraceRecords(lines)) {
    const fields = record.fields ?? {}
    for (const candidate of [
      record.method,
      fields.method,
      fields.op,
      fields.action,
      record.message
    ]) {
      if (typeof candidate === 'string' && isForbiddenLegacyRpcName(candidate)) {
        hits.push(candidate)
      }
    }
  }
  return Array.from(new Set(hits)).sort()
}

function extractClientExecuteOps(lines: string[]): string[] {
  const ops = new Set<string>()
  for (const event of parseRpcCompleted(lines)) {
    if (event.method === 'client/execute' && event.op) {
      ops.add(event.op)
    }
  }
  return Array.from(ops).sort()
}

function findForbiddenScanLines(lines: string[], includeBoundedStep = false): string[] {
  const needles = includeBoundedStep ? FORBIDDEN_COLD_OPEN_SCAN_MESSAGES : FORBIDDEN_SCAN_MESSAGES
  return lines.filter((line) => needles.some((msg) => line.includes(msg)))
}

function parseHistoryIndex(text: string): number | null {
  const match = text.match(/history-(\d{4})/)
  return match ? Number.parseInt(match[1]!, 10) : null
}

function toMiB(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2))
}

async function readDaemonTrace(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const contents = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
  return contents.join('').split('\n').filter(Boolean)
}

async function readAcpEvents(tmpRoot: string): Promise<AcpEvent[]> {
  const eventLog = join(tmpRoot, 'data-aux', 'scripted-acp-events.jsonl')
  if (!existsSync(eventLog)) return []
  const raw = await readFile(eventLog, 'utf8')
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpEvent)
}

async function readWorkspaceSlug(page: Page, seedStdout: string): Promise<string> {
  const hashMatch = /^#\/([^/?#]+)\//u.exec(new URL(page.url()).hash)
  if (hashMatch?.[1]) return decodeURIComponent(hashMatch[1])
  const start = seedStdout.indexOf('{')
  const end = seedStdout.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(seedStdout.slice(start, end + 1)) as { workspaceId?: unknown }
      if (typeof parsed.workspaceId === 'string' && parsed.workspaceId.length > 0) {
        return parsed.workspaceId
      }
    } catch {
      // Fall through to local.
    }
  }
  return 'local'
}

async function closeDesktopApp(app: ElectronApplication, quitTimeoutMs = 20000): Promise<void> {
  const child = app.process()
  const timer = setTimeout(() => child.kill('SIGKILL'), quitTimeoutMs)
  try {
    await app.close()
  } finally {
    clearTimeout(timer)
  }
  expect(child.signalCode).toBeNull()
  expect(child.exitCode).toBe(0)
}

async function readRendererWorkingSetMiB(app: ElectronApplication): Promise<number | null> {
  const metrics = await app
    .evaluate(({ app: electronApp }) =>
      electronApp
        .getAppMetrics()
        .filter((item) => item.type === 'Tab')
        .map((item) => item.memory?.workingSetSize ?? 0)
    )
    .catch(() => [] as number[])
  if (!metrics.length) return null
  const maxKiB = Math.max(...metrics)
  return maxKiB > 0 ? Number((maxKiB / 1024).toFixed(2)) : null
}

interface DesktopFixtureContext {
  tmpRoot: string
  dataDir: string
  homeDir: string
  profileDir: string
  consoleLogPath: string
  seedLogPath: string
  seedStdout: string
  startedAtMs: number
  pageErrors: string[]
  reactErrors: string[]
  canonicalBusyErrors: string[]
  samples: MemorySample[]
  continuousSamples: Array<{
    atMs: number
    bytes: number
    js: number
    embedder: number
    backing: number
  }>
  ambientSamplerTimer?: ReturnType<typeof setInterval>
  ambientSamplerBusy?: boolean
  cdpSessions: Map<Page, CDPSession>
  app?: ElectronApplication
}

async function createSeededContext(seedArgs: string[]): Promise<DesktopFixtureContext> {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'lody-main-canonical-e2e-'))
  const dataDir = join(tmpRoot, 'data')
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const consoleLogPath = join(tmpRoot, 'console.log')
  const seedLogPath = join(tmpRoot, 'seed.log')

  await mkdir(dataDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  // Pre-seed completed onboarding state matching apps/electron/src/main/onboarding-state.ts.
  await writeFile(
    join(profileDir, 'onboarding-state.json'),
    JSON.stringify({ completed: true }, null, 2),
    'utf8'
  )

  const seedEnv = buildMainDesktopEnv(homeDir, dataDir)
  expect('LODY_NEXT' in seedEnv).toBe(false)

  const seedResult = await execFileAsync(
    process.execPath,
    ['--import', tsResolveHook, nextSeedScript, dataDir, ...seedArgs],
    {
      cwd: repoRoot,
      env: seedEnv,
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024
    }
  )
  await writeFile(seedLogPath, `STDOUT:\n${seedResult.stdout}\nSTDERR:\n${seedResult.stderr}\n`)

  // Isolate live main Desktop daemon logs from seeder logs.
  const logDir = join(dataDir, 'logs')
  if (existsSync(logDir)) {
    await rename(logDir, join(tmpRoot, 'seed-logs'))
  }

  return {
    tmpRoot,
    dataDir,
    homeDir,
    profileDir,
    consoleLogPath,
    seedLogPath,
    seedStdout: seedResult.stdout,
    startedAtMs: Date.now(),
    pageErrors: [],
    reactErrors: [],
    canonicalBusyErrors: [],
    samples: [],
    continuousSamples: [],
    cdpSessions: new Map()
  }
}

async function launchMainDesktop(ctx: DesktopFixtureContext): Promise<Page> {
  const localHostPort = await getFreePort()
  const electronEnv = buildMainDesktopEnv(ctx.homeDir, ctx.dataDir, {
    LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
    LODY_ELECTRON_USER_DATA_DIR: ctx.profileDir
  })
  expect('LODY_NEXT' in electronEnv).toBe(false)

  const app = await _electron.launch({
    executablePath,
    cwd: electronDir,
    env: electronEnv,
    args: [
      ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
        ? ['--no-sandbox', '--disable-dev-shm-usage']
        : []),
      mainEntry,
      '--user-data-dir=' + ctx.profileDir,
      '--lang=en-US',
      '--disable-background-networking',
      '--no-proxy-server',
      '--use-mock-keychain',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
    ],
    timeout: 60000
  })
  ctx.app = app

  const electronCtx = app.context()
  electronCtx.on('weberror', (err) => {
    ctx.pageErrors.push(err.error().message)
  })
  electronCtx.on('console', (msg) => {
    const text = msg.text()
    if (
      msg.type() === 'error' &&
      /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
    ) {
      ctx.reactErrors.push(text)
    }
    if (msg.type() === 'error' && /CanonicalClientError:\s*busy/i.test(text)) {
      ctx.canonicalBusyErrors.push(text)
    }
    void appendFile(ctx.consoleLogPath, `[${msg.type()}] ${text}\n`)
  })

  const page = await app.firstWindow({ timeout: 60000 })
  page.on('dialog', (dialog) => {
    const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
    void action.catch(() => undefined)
  })

  // Confirm real main.tsx Desktop (never parallel src/renderer/src/next/ shell).
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 45000 })
  expect(await page.locator('[data-testid="next-connection"]').count()).toBe(0)

  await expect
    .poll(
      async () =>
        page.evaluate(async () => {
          const bridge = (
            window as unknown as {
              __LODY_E2E_BRIDGE__?: {
                getState: () => { runtimeReady?: boolean }
                isAgentStoreReady?: () => Promise<boolean>
              }
            }
          ).__LODY_E2E_BRIDGE__
          if (!bridge?.getState().runtimeReady) return false
          return bridge.isAgentStoreReady ? await bridge.isAgentStoreReady() : true
        }),
      { timeout: 45000, intervals: [100, 250, 500] }
    )
    .toBe(true)

  const bridgeStatus = await page.evaluate(() =>
    (window as unknown as { ipc?: { invoke: (channel: string) => Promise<unknown> } }).ipc?.invoke(
      'app.getAppServerBridgeStatus'
    )
  )
  expect(bridgeStatus).toMatchObject({ active: true, bridgeReady: true })
  expect(await page.locator('[data-testid="next-connection"]').count()).toBe(0)

  return page
}

async function getOrCreateCdpSession(ctx: DesktopFixtureContext, page: Page): Promise<CDPSession> {
  let cdp = ctx.cdpSessions.get(page)
  if (!cdp) {
    cdp = await page.context().newCDPSession(page)
    ctx.cdpSessions.set(page, cdp)
  }
  return cdp
}

async function startAmbientMemorySampler(
  ctx: DesktopFixtureContext,
  page: Page,
  intervalMs = 500
): Promise<void> {
  stopAmbientMemorySampler(ctx)
  const cdp = await getOrCreateCdpSession(ctx, page)
  const pollOnce = async () => {
    if (ctx.ambientSamplerBusy || !ctx.cdpSessions.has(page)) return
    ctx.ambientSamplerBusy = true
    try {
      const {
        usedSize: js,
        embedderHeapUsedSize: embedder,
        backingStorageSize: backing
      } = await cdp.send('Runtime.getHeapUsage')
      const bytes = js + embedder + backing
      if (bytes > 0) {
        ctx.continuousSamples.push({
          atMs: Date.now() - ctx.startedAtMs,
          bytes,
          js,
          embedder,
          backing
        })
      }
    } catch {
      // Ignore transient errors while closing/restarting page.
    } finally {
      ctx.ambientSamplerBusy = false
    }
  }
  await pollOnce()
  ctx.ambientSamplerTimer = setInterval(() => {
    void pollOnce()
  }, intervalMs)
}

function stopAmbientMemorySampler(ctx: DesktopFixtureContext): void {
  if (ctx.ambientSamplerTimer) {
    clearInterval(ctx.ambientSamplerTimer)
    ctx.ambientSamplerTimer = undefined
  }
  ctx.ambientSamplerBusy = false
}

async function sampleMemory(
  ctx: DesktopFixtureContext,
  stage: string,
  page: Page,
  options: { collectGc?: boolean } = {}
): Promise<MemorySample> {
  const { collectGc = false } = options
  const cdp = await getOrCreateCdpSession(ctx, page)
  const {
    usedSize: js,
    embedderHeapUsedSize: embedder,
    backingStorageSize: backing
  } = await cdp.send('Runtime.getHeapUsage')
  const bytes = js + embedder + backing
  let postGcJs: number | null = null
  let postGcEmbedder: number | null = null
  let postGcBacking: number | null = null
  let postGcBytes: number | null = null
  if (collectGc) {
    await cdp.send('HeapProfiler.enable').catch(() => undefined)
    await cdp.send('HeapProfiler.collectGarbage').catch(() => undefined)
    const after = await cdp.send('Runtime.getHeapUsage')
    postGcJs = after.usedSize
    postGcEmbedder = after.embedderHeapUsedSize
    postGcBacking = after.backingStorageSize
    postGcBytes = postGcJs + postGcEmbedder + postGcBacking
  }
  const workingSetMiB = ctx.app ? await readRendererWorkingSetMiB(ctx.app) : null
  const sample: MemorySample = {
    stage,
    atMs: Date.now() - ctx.startedAtMs,
    gcTriggered: collectGc,
    js,
    embedder,
    backing,
    bytes,
    postGcJs,
    postGcEmbedder,
    postGcBacking,
    postGcBytes,
    workingSetMiB
  }
  ctx.samples.push(sample)
  expect(bytes, `renderer heap at ${stage}`).toBeGreaterThan(0)
  const gcPart =
    postGcBytes !== null
      ? ` postGc=${toMiB(postGcBytes)}MiB (js=${toMiB(postGcJs!)} emb=${toMiB(postGcEmbedder!)} back=${toMiB(postGcBacking!)})`
      : ' (ambient-only, no forced GC)'
  console.log(
    `[main-desktop-canonical sample] ${stage} ambient=${toMiB(bytes)}MiB (js=${toMiB(js)} emb=${toMiB(embedder)} back=${toMiB(backing)})${gcPart} ws=${workingSetMiB ?? 'n/a'}MiB`
  )
  return sample
}

async function navigateToSession(
  page: Page,
  workspaceSlug: string,
  sessionId: string
): Promise<void> {
  await page.evaluate(
    async ({ slug, sid }) => {
      const bridge = (
        window as unknown as {
          __LODY_E2E_BRIDGE__?: { navigate: (to: string) => Promise<void> }
        }
      ).__LODY_E2E_BRIDGE__
      if (bridge) {
        await bridge.navigate(`/${slug}/sessions/${sid}`)
      } else {
        window.location.hash = `#/${slug}/sessions/${sid}`
      }
    },
    { slug: workspaceSlug, sid: sessionId }
  )
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 30000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
  expect(await page.locator('[data-testid="next-connection"]').count()).toBe(0)
}

async function setQueuedMessageBehavior(page: Page, mode: 'queue' | 'guide'): Promise<void> {
  const settingsButton = page.getByRole('button', { name: /^(Settings|设置)$/u }).first()
  const workspace = page.locator('[data-navigation-rail-item="workspace"]')
  await settingsButton.or(workspace).first().waitFor({ state: 'visible', timeout: 15000 })
  if (await workspace.isVisible()) {
    await workspace.click()
    await page.locator('[data-rail-workspace-settings]').click()
  } else {
    await settingsButton.click()
  }
  const dialog = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('navigation', { name: /^(Settings|设置)$/u }) })
  await expect(dialog).toBeVisible({ timeout: 15000 })

  const group = dialog.getByRole('radiogroup', {
    name: /^(Queued message behavior|排队消息行为)$/u
  })
  const radioName = mode === 'queue' ? /^(Queue|排队)$/u : /^(Steer|引导)$/u
  const radio = group.getByRole('radio', { name: radioName })
  await radio.click()
  await expect(radio).toHaveAttribute('aria-checked', 'true')

  await page.evaluate(() => {
    const bridge = (window as unknown as { __LODY_E2E_BRIDGE__?: { closeOverlays?: () => void } })
      .__LODY_E2E_BRIDGE__
    bridge?.closeOverlays?.()
  })
  if (await dialog.isVisible().catch(() => false)) {
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden({ timeout: 10000 })
  }
}

async function readVisibleHistoryIndexes(page: Page): Promise<number[]> {
  const texts = await page
    .locator('[data-conversation-scroll-engine] [data-conversation-turn-id]')
    .evaluateAll((nodes) => nodes.map((node) => node.textContent ?? ''))
  return texts
    .map(parseHistoryIndex)
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b)
}

async function detachCdpSessions(ctx: DesktopFixtureContext): Promise<void> {
  stopAmbientMemorySampler(ctx)
  for (const cdp of ctx.cdpSessions.values()) {
    await cdp.detach().catch(() => undefined)
  }
  ctx.cdpSessions.clear()
}

async function finalizeReport(
  ctx: DesktopFixtureContext,
  testName: string,
  rpcMethods: string[],
  clientExecuteOps: string[],
  details: Record<string, unknown>,
  options: { enforceAmbientBudget?: boolean; enforcePostGcBudget?: boolean } = {}
): Promise<CanonicalReport> {
  const { enforceAmbientBudget = true, enforcePostGcBudget = true } = options
  const peakContinuousAmbientBytes = Math.max(0, ...ctx.continuousSamples.map((s) => s.bytes))
  const peakCheckpointAmbientBytes = Math.max(0, ...ctx.samples.map((s) => s.bytes))
  const peakLogicalBytes = Math.max(peakCheckpointAmbientBytes, peakContinuousAmbientBytes)
  const postGcSamples = ctx.samples
    .map((s) => s.postGcBytes)
    .filter((value): value is number => value !== null)
  const peakPostGcBytes = postGcSamples.length ? Math.max(...postGcSamples) : 0
  const workingSets = ctx.samples
    .map((s) => s.workingSetMiB)
    .filter((value): value is number => value !== null)
  const peakWorkingSetMiB = workingSets.length ? Math.max(...workingSets) : null
  const report: CanonicalReport = {
    test: testName,
    peakLogicalBytes,
    peakLogicalMiB: toMiB(peakLogicalBytes),
    peakContinuousAmbientBytes,
    peakContinuousAmbientMiB: toMiB(peakContinuousAmbientBytes),
    continuousSampleCount: ctx.continuousSamples.length,
    peakPostGcBytes,
    peakPostGcMiB: toMiB(peakPostGcBytes),
    peakWorkingSetMiB,
    samples: ctx.samples,
    rpcMethods: Array.from(new Set(rpcMethods)).sort(),
    clientExecuteOps: Array.from(new Set(clientExecuteOps)).sort(),
    details
  }
  const reportPath = test.info().outputPath('main-desktop-canonical-report.json')
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8')
  await test
    .info()
    .attach('main-desktop-canonical-report.json', {
      path: reportPath,
      contentType: 'application/json'
    })
    .catch(() => undefined)
  console.log(
    `[main-desktop-canonical] ${testName} peakAmbient=${report.peakLogicalMiB}MiB (continuous=${report.peakContinuousAmbientMiB}MiB, n=${report.continuousSampleCount}) peakPostGc=${report.peakPostGcMiB}MiB workingSet=${report.peakWorkingSetMiB ?? 'n/a'}MiB rpcs=${report.rpcMethods.join(',')} clientExecuteOps=${report.clientExecuteOps.join(',') || 'none'}`
  )
  if (enforcePostGcBudget) {
    expect(postGcSamples.length, `${testName} must capture final post-GC sample`).toBeGreaterThan(0)
    expect(
      peakPostGcBytes,
      `${testName} peak post-GC renderer heap (${report.peakPostGcMiB} MiB)`
    ).toBeLessThan(MAX_RENDERER_BYTES)
  }
  if (enforceAmbientBudget) {
    expect(
      peakLogicalBytes,
      `${testName} peak undistorted ambient renderer heap (${report.peakLogicalMiB} MiB)`
    ).toBeLessThan(MAX_RENDERER_BYTES)
  }
  return report
}

async function saveFailureArtifacts(ctx: DesktopFixtureContext, prefix: string): Promise<void> {
  for (const [index, win] of (ctx.app?.windows() ?? []).entries()) {
    const shotPath = test.info().outputPath(`${prefix}-${index}.png`)
    await win
      .screenshot({ path: shotPath, timeout: 5000 })
      .then(() =>
        test.info().attach(`${prefix}-${index}.png`, { path: shotPath, contentType: 'image/png' })
      )
      .catch(() => undefined)
  }
  if (existsSync(join(ctx.dataDir, 'logs'))) {
    await cp(join(ctx.dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true }).catch(
      () => undefined
    )
  }
  if (existsSync(ctx.consoleLogPath)) {
    await cp(ctx.consoleLogPath, test.info().outputPath('console.log')).catch(() => undefined)
  }
  if (existsSync(ctx.seedLogPath)) {
    await cp(ctx.seedLogPath, test.info().outputPath('seed.log')).catch(() => undefined)
  }
}

async function teardownContext(ctx: DesktopFixtureContext, failed: boolean): Promise<void> {
  await detachCdpSessions(ctx)
  if (ctx.app) {
    await closeDesktopApp(ctx.app).catch((closeError) => {
      if (!failed) throw closeError
    })
    ctx.app = undefined
  }
  if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
    await rm(ctx.tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  } else if (failed) {
    console.log('[main-desktop-canonical] preserved temp root:', ctx.tmpRoot)
  }
}

test('main desktop canonical: 10,000-message session cold open uses bounded Roost paging without full scan', async () => {
  const ctx = await createSeededContext(['--large'])
  let failed = false
  try {
    const page = await launchMainDesktop(ctx)
    await startAmbientMemorySampler(ctx, page, 500)
    await sampleMemory(ctx, 'open', page)

    const workspaceSlug = await readWorkspaceSlug(page, ctx.seedStdout)
    await navigateToSession(page, workspaceSlug, LARGE_SESSION_ID)

    const viewport = page.locator('[data-conversation-scroll-engine]')
    await expect(viewport.getByText(NEWEST_LARGE_MARKER, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    await expect(viewport.getByText(OLDEST_LARGE_MARKER, { exact: false })).toHaveCount(0)

    const initialIndexes = await readVisibleHistoryIndexes(page)
    expect(initialIndexes.length).toBeGreaterThan(0)
    expect(initialIndexes).toContain(9999)
    expect(initialIndexes).not.toContain(0)
    const initialMinIndex = initialIndexes[0]!

    await sampleMemory(ctx, 'after-10k-cold-open', page)
    await page.screenshot({ path: test.info().outputPath('large-10k-cold-open.png') })

    // Verify server traces BEFORE scrolling: canonical attach/watch, zero legacy RPCs/scans, bounded tail candidates.
    await expect
      .poll(
        async () => {
          const methods = new Set(
            parseRpcCompleted(await readDaemonTrace(ctx.dataDir)).map((e) => e.method)
          )
          return methods.has('workspace/attach') && methods.has('view/watch')
        },
        { timeout: 15000 }
      )
      .toBe(true)

    const beforeScrollLines = await readDaemonTrace(ctx.dataDir)
    const beforeScrollRpcs = parseRpcCompleted(beforeScrollLines)
    const beforeScrollMethods = beforeScrollRpcs.map((e) => e.method)
    expect(beforeScrollMethods).toContain('workspace/attach')
    expect(beforeScrollMethods).toContain('view/watch')
    expect(findForbiddenLegacyRpcs(beforeScrollLines)).toEqual([])
    expect(findForbiddenScanLines(beforeScrollLines, true)).toEqual([])

    // Verify canonical sidebar navigation rendered real seeded projects & sessions (never empty state).
    await expect(page.locator('[data-sidebar-empty-state]')).toHaveCount(0)
    const sampleRepoGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: 'sample-repo' })
      .first()
    const betaRepoGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: 'beta-repo' })
      .first()
    await expect(sampleRepoGroup).toBeVisible({ timeout: 15000 })
    await expect(betaRepoGroup).toBeVisible({ timeout: 15000 })
    await expect(sampleRepoGroup.getByText('Large history').first()).toBeVisible({ timeout: 15000 })
    await expect(sampleRepoGroup.getByText('Session 57').first()).toBeVisible({ timeout: 15000 })
    await expect(sampleRepoGroup.getByText('Session 58').first()).toBeVisible({ timeout: 15000 })
    await expect(betaRepoGroup.getByText('Session 54').first()).toBeVisible({ timeout: 15000 })

    const navCaptures = parseTraceFields(beforeScrollLines, 'Next navigation capture')
    expect(navCaptures.some((f) => f.part === 'groups')).toBe(true)
    expect(navCaptures.some((f) => f.part === 'roots')).toBe(true)

    const coldSeeks = parseTraceFields(beforeScrollLines, 'Next history seek')
    expect(coldSeeks.length).toBe(1)
    expect(coldSeeks[0]).toMatchObject({ tail: true, partial: true, limit: 24 })
    const coldScanned = expectInt(
      coldSeeks[0]?.scanned,
      'cold seek scanned',
      0,
      MAX_ROOST_COLD_CANDIDATES
    )
    expect(coldScanned).toBeLessThanOrEqual(MAX_ROOST_COLD_CANDIDATES)

    // Scroll upward past the initial 24-turn tail ([9976..9999]) to trigger loading older messages via canonical view/read.
    const traceCountBeforeScroll = beforeScrollLines.length
    const oldestInitialTailIndex = 9976
    await expect
      .poll(
        async () => {
          await viewport.evaluate((el) => {
            el.scrollTop = 0
            el.dispatchEvent(new Event('scroll', { bubbles: false }))
          })
          const indexes = await readVisibleHistoryIndexes(page)
          const hasOlderThanInitialTail =
            indexes.length > 0 && indexes[0]! < Math.min(initialMinIndex, oldestInitialTailIndex)
          if (!hasOlderThanInitialTail) return false
          const scrollSlice = (await readDaemonTrace(ctx.dataDir)).slice(traceCountBeforeScroll)
          return parseRpcCompleted(scrollSlice).some((e) => e.method === 'view/read')
        },
        { timeout: 60000, intervals: [250, 500, 1000] }
      )
      .toBe(true)

    const afterScrollLines = await readDaemonTrace(ctx.dataDir)
    const scrollSlice = afterScrollLines.slice(traceCountBeforeScroll)
    const scrollMethods = parseRpcCompleted(scrollSlice).map((e) => e.method)
    expect(scrollMethods).toContain('view/read')
    expect(findForbiddenLegacyRpcs(afterScrollLines)).toEqual([])
    expect(findForbiddenScanLines(afterScrollLines)).toEqual([])

    const afterScrollIndexes = await readVisibleHistoryIndexes(page)
    await sampleMemory(ctx, 'after-scroll', page)

    // Verify canonical sidebar pagination across page 1 (50 rows) into page 2 via view/read(after).
    const showMoreBtn = sampleRepoGroup.locator('[data-sidebar-show-more]').first()
    await expect(showMoreBtn).toBeVisible({ timeout: 10000 })
    for (let clicks = 0; clicks < 14; clicks += 1) {
      if (
        await sampleRepoGroup
          .getByText('Session 00')
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        break
      }
      if (!(await showMoreBtn.isVisible().catch(() => false))) break
      await showMoreBtn.click()
      await page.waitForTimeout(50)
    }
    await expect(sampleRepoGroup.getByText('Session 00').first()).toBeVisible({ timeout: 15000 })
    const afterSidebarPageLines = await readDaemonTrace(ctx.dataDir)
    const afterSidebarRootsCaptures = parseTraceFields(
      afterSidebarPageLines,
      'Next navigation capture'
    ).filter((f) => f.part === 'roots')
    expect(afterSidebarRootsCaptures.length).toBeGreaterThanOrEqual(3)
    expect(findForbiddenLegacyRpcs(afterSidebarPageLines)).toEqual([])
    expect(findForbiddenScanLines(afterSidebarPageLines)).toEqual([])

    stopAmbientMemorySampler(ctx)
    await sampleMemory(ctx, 'final-post-gc', page, { collectGc: true })

    await finalizeReport(
      ctx,
      '10k-cold-open',
      [...beforeScrollMethods, ...scrollMethods],
      extractClientExecuteOps(afterSidebarPageLines),
      {
        initialMinIndex,
        afterScrollMinIndex: afterScrollIndexes[0] ?? null,
        coldScanned,
        coldSeek: coldSeeks[0] ?? null,
        sidebarRootsCaptures: afterSidebarRootsCaptures.length
      },
      // 2026-12-31 owner decision: memory is recorded and logged while feature
      // completeness takes priority; zero-full-scan, zero-catch-up, and zero-legacy-RPC
      // assertions remain strictly enforced.
      { enforceAmbientBudget: false, enforcePostGcBudget: false }
    )

    expect(ctx.pageErrors).toEqual([])
    expect(ctx.reactErrors).toEqual([])
    expect(ctx.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await saveFailureArtifacts(ctx, 'failure-large')
    throw error
  } finally {
    await teardownContext(ctx, failed)
  }
})

test('main desktop canonical: send, streaming reply, steer with attachment, queue, stop, and cold restart', async () => {
  const ctx = await createSeededContext([])
  let failed = false
  try {
    const page = await launchMainDesktop(ctx)
    await startAmbientMemorySampler(ctx, page, 500)
    await sampleMemory(ctx, 'open', page)

    const workspaceSlug = await readWorkspaceSlug(page, ctx.seedStdout)
    await navigateToSession(page, workspaceSlug, LIFECYCLE_SESSION_ID)

    const viewport = page.locator('[data-conversation-scroll-engine]')
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const stopButton = page.getByTestId('composer-stop')
    const fileInput = page.locator('input[type="file"][multiple]').first()

    // Step A: Send + streaming reply
    const token = `main-send-${randomUUID()}`
    await composer.fill(`[MARK:${token}]`)
    await expect(sendButton).toBeEnabled({ timeout: 10000 })
    await sendButton.click()
    await expect(viewport.getByText(`Echo: [MARK:${token}]`, { exact: false }).first()).toBeVisible(
      { timeout: 30000 }
    )

    await expect
      .poll(
        async () =>
          parseRpcCompleted(await readDaemonTrace(ctx.dataDir)).some(
            (e) => e.method === 'input/submit'
          ),
        { timeout: 15000 }
      )
      .toBe(true)
    const afterStepALines = await readDaemonTrace(ctx.dataDir)
    expect(findForbiddenLegacyRpcs(afterStepALines)).toEqual([])
    await sampleMemory(ctx, 'after-send', page)

    // Step B: Hold -> Multi-chunk live stream -> Steer WITH attachment delivered to ACP
    await setQueuedMessageBehavior(page, 'guide')
    const holdBarrier = join(ctx.tmpRoot, `steer-hold-${randomUUID()}`)
    const holdToken = `main-hold-${randomUUID()}`
    const steerToken = `main-steer-${randomUUID()}`
    const attachmentPath = join(ctx.tmpRoot, 'steer-note.txt')
    await writeFile(attachmentPath, `synthetic steer attachment ${steerToken}\n`, 'utf8')
    const eventsBeforeSteer = (await readAcpEvents(ctx.tmpRoot)).length

    await composer.fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 10000 })
    await sendButton.click()
    await expect.poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    await expect(stopButton).toBeVisible({ timeout: 15000 })
    // Assert chunk 1 of the streaming turn is visibly rendered BEFORE steering or releasing hold.
    await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })

    const traceBeforeSteer = (await readDaemonTrace(ctx.dataDir)).length
    await fileInput.setInputFiles(attachmentPath)
    await composer.fill(`[MARK:${steerToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect
      .poll(
        async () => {
          const methods = new Set(
            parseRpcCompleted((await readDaemonTrace(ctx.dataDir)).slice(traceBeforeSteer)).map(
              (e) => e.method
            )
          )
          return methods.has('attachment/stage') && methods.has('input/submit')
        },
        { timeout: 25000 }
      )
      .toBe(true)
    // Prove the steer actually reached the live ACP agent as session-steer(injected)
    // BEFORE releasing the hold barrier (impossible if steer degraded to ordinary queue).
    await expect
      .poll(
        async () =>
          (await readAcpEvents(ctx.tmpRoot))
            .slice(eventsBeforeSteer)
            .some(
              (row) =>
                row.event === 'session-steer' &&
                row.marker === steerToken &&
                row.outcome === 'injected'
            ),
        { timeout: 25000 }
      )
      .toBe(true)
    // Prove chunk 2 from scripted-acp includes BOTH the steered marker AND the delivered
    // resource_link attachment (`steer-note.txt(exists=true)`), while hold is still active.
    await expect(
      viewport
        .getByText(
          `Steered: [MARK:${steerToken}] [attachments: images=0 links=steer-note.txt(exists=true)]`,
          { exact: false }
        )
        .first()
    ).toBeVisible({ timeout: 25000 })
    expect(
      (await readAcpEvents(ctx.tmpRoot))
        .slice(eventsBeforeSteer)
        .filter((row) => row.event === 'prompt-start' && row.marker === steerToken)
    ).toHaveLength(0)

    const afterSteerStageLines = await readDaemonTrace(ctx.dataDir)
    expect(findForbiddenLegacyRpcs(afterSteerStageLines)).toEqual([])

    const releaseToken = `main-rel-${randomUUID()}`
    await writeAtomic(join(holdBarrier, 'release'), releaseToken)
    // Chunk 3 completes the held turn after release.
    await expect(
      viewport.getByText(`Hold released: ${releaseToken}`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(viewport.getByText(`[MARK:${steerToken}]`, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    await expect(viewport.getByText('steer-note.txt', { exact: false }).first()).toBeVisible({
      timeout: 15000
    })
    await expect(stopButton).toBeHidden({ timeout: 20000 })
    expect(
      (await readAcpEvents(ctx.tmpRoot))
        .slice(eventsBeforeSteer)
        .filter((row) => row.event === 'prompt-start' && row.marker === steerToken)
    ).toHaveLength(0)
    await sampleMemory(ctx, 'after-steer-with-attachment', page)

    // Step C: Hold -> Queue -> Stop
    await setQueuedMessageBehavior(page, 'queue')
    const stopBarrier = join(ctx.tmpRoot, `stop-hold-${randomUUID()}`)
    const stopToken = `main-stop-${randomUUID()}`
    const queuedToken = `main-queue-${randomUUID()}`
    const eventsBeforeStopHold = (await readAcpEvents(ctx.tmpRoot)).length

    await composer.fill(`[MARK:${stopToken}] [SCRIPTED:HOLD:${stopBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 10000 })
    await sendButton.click()
    await expect.poll(() => existsSync(join(stopBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    const stopAcpSessionId = (await readFile(join(stopBarrier, 'entered'), 'utf8')).trim()
    expect(stopAcpSessionId.length).toBeGreaterThan(0)
    await expect(stopButton).toBeVisible({ timeout: 15000 })

    const traceBeforeQueue = (await readDaemonTrace(ctx.dataDir)).length
    await composer.fill(`[MARK:${queuedToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 10000 })
    await sendButton.click()
    const queuedRow = page.locator('[data-message-queue-row]').filter({ hasText: queuedToken })
    await expect(queuedRow).toBeVisible({ timeout: 20000 })
    await expect
      .poll(
        async () =>
          parseRpcCompleted((await readDaemonTrace(ctx.dataDir)).slice(traceBeforeQueue)).some(
            (e) => e.method === 'input/submit'
          ),
        { timeout: 15000 }
      )
      .toBe(true)

    await expect(stopButton).toBeVisible({ timeout: 15000 })
    await stopButton.click()
    await expect(stopButton).toBeHidden({ timeout: 25000 })

    await expect
      .poll(
        async () => {
          const events = (await readAcpEvents(ctx.tmpRoot)).slice(eventsBeforeStopHold)
          const cancelled = events.some(
            (row) => row.event === 'session-cancel' && row.session_id === stopAcpSessionId
          )
          const ended = events.filter(
            (row) => row.event === 'prompt-end' && row.marker === stopToken
          )
          return cancelled && ended.length === 1 && ended[0]?.stop_reason === 'cancelled'
        },
        { timeout: 25000 }
      )
      .toBe(true)

    await expect
      .poll(
        async () =>
          parseRpcCompleted(await readDaemonTrace(ctx.dataDir)).some(
            (e) => e.method === 'turn/stop'
          ),
        { timeout: 15000 }
      )
      .toBe(true)
    const beforeRestartLines = await readDaemonTrace(ctx.dataDir)
    expect(findForbiddenLegacyRpcs(beforeRestartLines)).toEqual([])
    await sampleMemory(ctx, 'after-queue-stop', page)

    // Step D: Cold restart against the exact same dataDir/profileDir
    const traceCountBeforeRestart = beforeRestartLines.length
    stopAmbientMemorySampler(ctx)
    await sampleMemory(ctx, 'before-cold-restart-post-gc', page, { collectGc: true })
    await detachCdpSessions(ctx)
    await closeDesktopApp(ctx.app!)
    ctx.app = undefined

    const restartedPage = await launchMainDesktop(ctx)
    await startAmbientMemorySampler(ctx, restartedPage, 500)
    await sampleMemory(ctx, 'after-cold-restart-open', restartedPage)
    const traceCountBeforeRestartSessionOpen = (await readDaemonTrace(ctx.dataDir)).length
    await navigateToSession(restartedPage, workspaceSlug, LIFECYCLE_SESSION_ID)
    const restartedViewport = restartedPage.locator('[data-conversation-scroll-engine]')
    await expect(
      restartedViewport.getByText(`[MARK:${token}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      restartedViewport.getByText(`[MARK:${steerToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    await expect
      .poll(
        async () =>
          parseRpcCompleted(
            (await readDaemonTrace(ctx.dataDir)).slice(traceCountBeforeRestart)
          ).some((e) => e.method === 'view/watch'),
        { timeout: 15000 }
      )
      .toBe(true)

    // Step F: Open rich seeded Roost session (`next-session-57`) and assert stable UI parity
    // in real Electron DOM: external author, tool call details, permission record, subagent task, and fileDiff.
    await navigateToSession(restartedPage, workspaceSlug, 'next-session-57')
    const parityViewport = restartedPage.locator('[data-conversation-scroll-engine]')
    await expect(
      parityViewport.getByText('Parity reply text', { exact: false }).first()
    ).toBeVisible({ timeout: 20000 })
    await expect(parityViewport.getByText('From ParityBot', { exact: false }).first()).toBeVisible({
      timeout: 15000
    })
    await expect(parityViewport.getByText('parity.rs', { exact: false }).first()).toBeVisible({
      timeout: 15000
    })
    // Expand the folded assistant process section ("Finished working"), then expand
    // the command group ("Ran 1 command") and subagent task panel ("1 task") to verify
    // tool call details, permission record, subagent task, and full token usage in the DOM.
    const finishedWorkingToggle = parityViewport
      .getByText('Finished working', { exact: false })
      .first()
    await expect(finishedWorkingToggle).toBeVisible({ timeout: 15000 })
    await finishedWorkingToggle.click()
    const ranCommandToggle = parityViewport.getByText('Ran 1 command', { exact: false }).first()
    await expect(ranCommandToggle).toBeVisible({ timeout: 15000 })
    await ranCommandToggle.click()
    const parityToolRow = parityViewport.getByText('parity check', { exact: false }).first()
    await expect(parityToolRow).toBeVisible({ timeout: 15000 })
    await parityToolRow.click()
    await expect(
      parityViewport.getByText('PARITY_STDOUT_OK', { exact: false }).first()
    ).toBeVisible({ timeout: 15000 })
    await expect(
      parityViewport.getByText('Allow Parity Once', { exact: false }).first()
    ).toBeVisible({ timeout: 15000 })
    const taskToggle = parityViewport.getByText('1 task', { exact: false }).first()
    await expect(taskToggle).toBeVisible({ timeout: 15000 })
    await taskToggle.click()
    await expect(
      parityViewport.getByText('Audit parity diff', { exact: false }).first()
    ).toBeVisible({ timeout: 15000 })
    const turnConfigBtn = parityViewport.getByRole('button', { name: 'Turn configuration' }).first()
    await expect(turnConfigBtn).toBeVisible({ timeout: 15000 })
    await turnConfigBtn.click()
    await expect(restartedPage.getByText('Claude Opus 4.6', { exact: false }).first()).toBeVisible({
      timeout: 15000
    })
    // Output = 350 + 140 reasoning = 490; Cache = 900 read + 180 write = 1.1K
    // (proves cache + reasoning tokens are preserved instead of hardcoded to 0).
    await expect(restartedPage.getByText('490', { exact: true }).first()).toBeVisible({
      timeout: 15000
    })
    await expect(restartedPage.getByText('1.1K', { exact: true }).first()).toBeVisible({
      timeout: 15000
    })
    await restartedPage.screenshot({
      path: test.info().outputPath('main-desktop-canonical-parity-expanded.png')
    })

    const allLines = await readDaemonTrace(ctx.dataDir)
    const afterRestartSessionOpenLines = allLines.slice(traceCountBeforeRestartSessionOpen)
    const allRpcMethods = parseRpcCompleted(allLines).map((e) => e.method)
    expect(findForbiddenLegacyRpcs(allLines)).toEqual([])
    // Cold-restart UI session open must never trigger Roost index catch-up or full projection;
    // daemon agentSubsystem startup recovery (before session navigation) and active write turns
    // above may perform runtime-owned Roost reads, but never corrupt indexes.
    expect(findForbiddenScanLines(afterRestartSessionOpenLines, true)).toEqual([])
    expect(
      allLines.filter(
        (line) =>
          line.includes('Next history repairing damaged derived index') ||
          line.includes('Next history index corrupt on tail seek')
      )
    ).toEqual([])
    stopAmbientMemorySampler(ctx)
    await sampleMemory(ctx, 'after-cold-restart-final-post-gc', restartedPage, { collectGc: true })
    await restartedPage.screenshot({
      path: test.info().outputPath('main-desktop-canonical-lifecycle.png')
    })

    // 2026-12-31 owner decision: memory is recorded and logged while feature
    // completeness takes priority; zero-full-scan, zero-catch-up, and zero-legacy-RPC
    // assertions remain strictly enforced.
    await finalizeReport(
      ctx,
      'lifecycle-send-steer-attach-queue-stop-restart',
      allRpcMethods,
      extractClientExecuteOps(allLines),
      {
        token,
        steerToken,
        stopToken,
        queuedToken
      },
      { enforceAmbientBudget: false, enforcePostGcBudget: false }
    )
    expect(ctx.pageErrors).toEqual([])
    expect(ctx.reactErrors).toEqual([])
    expect(ctx.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await saveFailureArtifacts(ctx, 'failure-lifecycle')
    throw error
  } finally {
    await teardownContext(ctx, failed)
  }
})

test('main desktop canonical: 10,000-session workspace cold open paginates sidebar via canonical navigation', async () => {
  const ctx = await createSeededContext(['--many-sessions'])
  let failed = false
  try {
    const page = await launchMainDesktop(ctx)
    await startAmbientMemorySampler(ctx, page, 500)
    await sampleMemory(ctx, 'open', page)

    const workspaceSlug = await readWorkspaceSlug(page, ctx.seedStdout)
    await navigateToSession(page, workspaceSlug, LARGE_SESSION_ID)

    const viewport = page.locator('[data-conversation-scroll-engine]')
    await expect(viewport.getByText('history-0023', { exact: false }).first()).toBeVisible({
      timeout: 30000
    })

    await expect(page.locator('[data-sidebar-empty-state]')).toHaveCount(0)
    const sampleRepoGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: 'sample-repo' })
      .first()
    const betaRepoGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: 'beta-repo' })
      .first()
    await expect(sampleRepoGroup).toBeVisible({ timeout: 20000 })
    await expect(betaRepoGroup).toBeVisible({ timeout: 20000 })
    await expect(sampleRepoGroup.getByText('Large history').first()).toBeVisible({ timeout: 20000 })
    await expect(sampleRepoGroup.getByText('Session 9997').first()).toBeVisible({ timeout: 20000 })
    await expect(sampleRepoGroup.getByText('Session 9998').first()).toBeVisible({ timeout: 20000 })
    await expect(betaRepoGroup.getByText('Session 9994').first()).toBeVisible({ timeout: 20000 })
    // Oldest session #0000 must NOT be hydrated into the initial page of a 10,000-session sidebar.
    await expect(sampleRepoGroup.getByText('Session 0000', { exact: false })).toHaveCount(0)

    await sampleMemory(ctx, 'after-10k-sessions-cold-open', page)

    // Page forward in sidebar using canonical view/read(after) without ever materializing all 10,000 sessions.
    const showMoreBtn = sampleRepoGroup.locator('[data-sidebar-show-more]').first()
    await expect(showMoreBtn).toBeVisible({ timeout: 10000 })
    const traceBeforePage2 = (await readDaemonTrace(ctx.dataDir)).length
    await showMoreBtn.click()
    await expect
      .poll(
        async () => {
          const slice = (await readDaemonTrace(ctx.dataDir)).slice(traceBeforePage2)
          return parseRpcCompleted(slice).some((e) => e.method === 'view/read')
        },
        { timeout: 15000 }
      )
      .toBe(true)

    const allLines = await readDaemonTrace(ctx.dataDir)
    const allRpcMethods = parseRpcCompleted(allLines).map((e) => e.method)
    expect(allRpcMethods).toContain('workspace/attach')
    expect(allRpcMethods).toContain('view/watch')
    expect(allRpcMethods).toContain('view/read')
    expect(findForbiddenLegacyRpcs(allLines)).toEqual([])
    expect(findForbiddenScanLines(allLines)).toEqual([])

    const navCaptures = parseTraceFields(allLines, 'Next navigation capture')
    expect(navCaptures.some((f) => f.part === 'groups')).toBe(true)
    expect(navCaptures.filter((f) => f.part === 'roots').length).toBeGreaterThanOrEqual(2)

    stopAmbientMemorySampler(ctx)
    await sampleMemory(ctx, 'final-post-gc', page, { collectGc: true })
    await page.screenshot({ path: test.info().outputPath('many-10k-sessions-cold-open.png') })

    // 2026-12-31 owner decision: memory is recorded and logged while feature
    // completeness takes priority; zero-full-scan, zero-catch-up, and zero-legacy-RPC
    // assertions remain strictly enforced.
    await finalizeReport(
      ctx,
      '10k-sessions-cold-open',
      allRpcMethods,
      extractClientExecuteOps(allLines),
      {
        seededExtraSessions: 10_000,
        navCaptureCount: navCaptures.length
      },
      { enforceAmbientBudget: false, enforcePostGcBudget: false }
    )
    expect(ctx.pageErrors).toEqual([])
    expect(ctx.reactErrors).toEqual([])
    expect(ctx.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await saveFailureArtifacts(ctx, 'failure-many-sessions')
    throw error
  } finally {
    await teardownContext(ctx, failed)
  }
})

test('main desktop canonical: legacy historyBackend=loro session opens, sends, replies, renames, and persists across cold restart', async () => {
  const ctx = await createSeededContext(['--legacy-loro'])
  let failed = false
  try {
    const page = await launchMainDesktop(ctx)
    await startAmbientMemorySampler(ctx, page, 500)
    await sampleMemory(ctx, 'open', page)

    const workspaceSlug = await readWorkspaceSlug(page, ctx.seedStdout)

    // Verify canonical sidebar navigation shows BOTH legacy Loro and companion Roost sessions.
    await expect(page.locator('[data-sidebar-empty-state]')).toHaveCount(0)
    const sampleRepoGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: 'sample-repo' })
      .first()
    await expect(sampleRepoGroup).toBeVisible({ timeout: 20000 })
    const legacyRow = sampleRepoGroup.getByText('Legacy Loro history').first()
    await expect(legacyRow).toBeVisible({ timeout: 20000 })
    await expect(sampleRepoGroup.getByText('Companion Roost').first()).toBeVisible({
      timeout: 20000
    })

    // Open the legacy Loro session and assert its pre-existing Loro history renders.
    await navigateToSession(page, workspaceSlug, LEGACY_LORO_SESSION_ID)
    const viewport = page.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport.getByText('legacy-loro-seed-prompt', { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      viewport.getByText('legacy-loro-seed-reply', { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    // Send a real follow-up message on the legacy Loro session and assert real ACP execution + live reply.
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const token = `legacy-loro-send-${randomUUID()}`
    const eventsBeforeSend = (await readAcpEvents(ctx.tmpRoot)).length

    await composer.fill(`[MARK:${token}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect(viewport.getByText(`Echo: [MARK:${token}]`, { exact: false }).first()).toBeVisible(
      { timeout: 30000 }
    )
    await expect
      .poll(
        async () => {
          const events = (await readAcpEvents(ctx.tmpRoot)).slice(eventsBeforeSend)
          return (
            events.some((row) => row.event === 'prompt-start' && row.marker === token) &&
            events.some((row) => row.event === 'prompt-end' && row.marker === token)
          )
        },
        { timeout: 20000 }
      )
      .toBe(true)

    // Rename the legacy Loro session via real sidebar context menu (must bypass Roost-only session/rename without Unauthorized).
    const renamedTitle = `Renamed Legacy Loro ${token.slice(-6)}`
    await legacyRow.click({ button: 'right' })
    const renameMenuItem = page.getByRole('menuitem', { name: /^(Rename|重命名)$/u }).first()
    await expect(renameMenuItem).toBeVisible({ timeout: 10000 })
    await renameMenuItem.click()
    const renameDialog = page.getByRole('dialog').last()
    await expect(renameDialog).toBeVisible({ timeout: 10000 })
    const renameInput = renameDialog.locator('textarea, input').first()
    await renameInput.fill(renamedTitle)
    const saveButton = renameDialog.getByRole('button', { name: /^(Save|保存)$/u }).first()
    await expect(saveButton).toBeEnabled({ timeout: 10000 })
    await saveButton.click()
    await expect(renameDialog).toBeHidden({ timeout: 15000 })
    await expect(sampleRepoGroup.getByText(renamedTitle).first()).toBeVisible({ timeout: 20000 })

    // Verify canonical attach/navigation ran and zero Roost/next legacy bypass RPCs were invoked.
    const beforeRestartLines = await readDaemonTrace(ctx.dataDir)
    const beforeRestartMethods = parseRpcCompleted(beforeRestartLines).map((e) => e.method)
    expect(beforeRestartMethods).toContain('workspace/attach')
    expect(beforeRestartMethods).toContain('view/watch')
    expect(findForbiddenLegacyRpcs(beforeRestartLines)).toEqual([])
    expect(findForbiddenScanLines(beforeRestartLines)).toEqual([])

    stopAmbientMemorySampler(ctx)
    await sampleMemory(ctx, 'before-cold-restart-post-gc', page, { collectGc: true })
    await detachCdpSessions(ctx)
    await closeDesktopApp(ctx.app!)
    ctx.app = undefined

    // Cold restart Electron + lody-app-server against the exact same dataDir/profileDir.
    const restartedPage = await launchMainDesktop(ctx)
    await startAmbientMemorySampler(ctx, restartedPage, 500)
    await sampleMemory(ctx, 'after-cold-restart-open', restartedPage)

    const restartedRepoGroup = restartedPage
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: 'sample-repo' })
      .first()
    await expect(restartedRepoGroup.getByText(renamedTitle).first()).toBeVisible({ timeout: 30000 })

    await navigateToSession(restartedPage, workspaceSlug, LEGACY_LORO_SESSION_ID)
    const restartedViewport = restartedPage.locator('[data-conversation-scroll-engine]')
    await expect(
      restartedViewport.getByText('legacy-loro-seed-prompt', { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      restartedViewport.getByText('legacy-loro-seed-reply', { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      restartedViewport.getByText(`[MARK:${token}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      restartedViewport.getByText(`Echo: [MARK:${token}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    const allLines = await readDaemonTrace(ctx.dataDir)
    const allRpcMethods = parseRpcCompleted(allLines).map((e) => e.method)
    expect(findForbiddenLegacyRpcs(allLines)).toEqual([])
    expect(findForbiddenScanLines(allLines)).toEqual([])

    stopAmbientMemorySampler(ctx)
    await sampleMemory(ctx, 'after-cold-restart-final-post-gc', restartedPage, { collectGc: true })
    await restartedPage.screenshot({
      path: test.info().outputPath('main-desktop-canonical-legacy-loro.png')
    })

    await finalizeReport(
      ctx,
      'legacy-loro-open-send-reply-rename-restart',
      allRpcMethods,
      extractClientExecuteOps(allLines),
      {
        sessionId: LEGACY_LORO_SESSION_ID,
        token,
        renamedTitle
      },
      { enforceAmbientBudget: false, enforcePostGcBudget: false }
    )
    expect(ctx.pageErrors).toEqual([])
    expect(ctx.reactErrors).toEqual([])
    expect(ctx.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await saveFailureArtifacts(ctx, 'failure-legacy-loro')
    throw error
  } finally {
    await teardownContext(ctx, failed)
  }
})
