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
const LARGE_HISTORY_TITLE = 'Large history'
const ARCHIVED_SESSION_TITLE = 'Session 59'
const SEARCH_SESSION_TITLE = 'Session 05'
const OLDEST_MARKER = 'history-0000'
const NEWEST_MARKER = 'history-0999'

test.setTimeout(240000)

// CDP reports the Renderer isolate separately from Electron/Chromium's process RSS.
// Include V8, Blink's JS-bound objects and ArrayBuffer/Wasm backing stores.
interface MemoryReport {
  samples: {
    stage: string
    window: string
    js: number
    embedder: number
    backing: number
    bytes: number
  }[]
  windowPeaks: Record<string, number>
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

function buildLocalEnv(
  homeDir: string,
  dataDir: string,
  extra: Record<string, string>
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.startsWith('LODY_') || key.startsWith('VITE_')) continue
    env[key] = value
  }
  return {
    ...env,
    HOME: homeDir,
    LODY_DATA_DIR: dataDir,
    LODY_PLATFORM: 'local',
    LODY_E2E: '1',
    LODY_NEXT: '1',
    LODY_APP_SERVER_BIN: appServerBin,
    LODY_PARITY_RUST_BIN: rustCliBin,
    LODY_RUST_CLI_BIN: rustCliBin,
    LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
    ...extra
  }
}

function readWorkspaceIdFromText(text: string): string {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1)) as { workspaceId?: unknown }
      if (typeof parsed.workspaceId === 'string' && parsed.workspaceId.length > 0) {
        return parsed.workspaceId
      }
    } catch {
      // Fall through to line-by-line scan.
    }
  }
  for (const line of text.split(/\r?\n/).reverse()) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed = JSON.parse(trimmed) as { workspaceId?: unknown }
      if (typeof parsed.workspaceId === 'string' && parsed.workspaceId.length > 0) {
        return parsed.workspaceId
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return ''
}

async function readWorkspaceId(dataDir: string, seedStdout: string): Promise<string> {
  const fromStdout = readWorkspaceIdFromText(seedStdout)
  if (fromStdout) return fromStdout
  const catalogPath = join(dataDir, 'workspace-catalog.json')
  if (!existsSync(catalogPath)) return ''
  try {
    const catalog = JSON.parse(await readFile(catalogPath, 'utf8')) as {
      workspaces?: { workspaceId?: unknown; state?: unknown }[]
    }
    const active = catalog.workspaces?.find((row) => row.state !== 'archived')
    return typeof active?.workspaceId === 'string' ? active.workspaceId : ''
  } catch {
    return ''
  }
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

async function waitForConnection(page: Page, timeout = 30000): Promise<void> {
  await expect(page.getByTestId('next-connection')).toHaveAttribute('data-state', 'connected', {
    timeout
  })
}

function parseHistoryIndex(text: string): number | null {
  const match = text.match(/history-(\d{4})/)
  return match ? Number.parseInt(match[1]!, 10) : null
}

async function readVisibleHistory(page: Page): Promise<{ ids: string[]; texts: string[] }> {
  return page.getByTestId('next-message').evaluateAll((nodes) => ({
    ids: nodes.map((node) => node.getAttribute('data-message-id') ?? ''),
    texts: nodes.map((node) => node.textContent ?? '')
  }))
}

async function readSessionRows(page: Page): Promise<{ id: string; text: string }[]> {
  return page.getByTestId('next-session').evaluateAll((nodes) =>
    nodes.map((node) => ({
      id: node.getAttribute('data-session-id') ?? '',
      text: (node.textContent ?? '').trim()
    }))
  )
}

const ACTIVE_SESSION_COUNT = 60

interface ListIndexEvent {
  rebuild: boolean
  examined: number
  visited: number
  changed: number
  rows: number
}

interface HistoryAdvancedEvent {
  events: number
  from: number
  to: number
}

function parseTraceFields(lines: string[], message: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const line of lines) {
    if (!line.includes(message)) continue
    const parsed = JSON.parse(line) as { message?: unknown; fields?: unknown }
    if (parsed.message === message && parsed.fields && typeof parsed.fields === 'object') {
      out.push(parsed.fields as Record<string, unknown>)
    }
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

function readListIndexEvents(lines: string[]): ListIndexEvent[] {
  return parseTraceFields(lines, 'Next session list index').map((fields) => {
    expect(typeof fields.rebuild, 'rebuild').toBe('boolean')
    return {
      rebuild: fields.rebuild as boolean,
      examined: expectInt(fields.examined, 'examined'),
      visited: expectInt(fields.visited, 'visited'),
      changed: expectInt(fields.changed, 'changed'),
      rows: expectInt(fields.rows, 'rows')
    }
  })
}

function assertListIndexSlice(events: ListIndexEvent[], maxRebuilds: number): void {
  expect(events.filter((e) => e.rebuild).length).toBeLessThanOrEqual(maxRebuilds)
  for (const event of events) {
    expect(event.rows).toBe(ACTIVE_SESSION_COUNT)
    if (!event.rebuild) {
      expect(event.examined).toBe(0)
      expect(event.visited).toBeLessThan(event.rows)
    }
  }
}

function readHistoryAdvancedEvents(lines: string[]): HistoryAdvancedEvent[] {
  return parseTraceFields(lines, 'Next history index advanced').map((fields) => {
    const events = expectInt(fields.events, 'events', 1, 64)
    const from = expectInt(fields.from, 'from')
    const to = expectInt(fields.to, 'to', from + 1)
    return { events, from, to }
  })
}

async function countMessagesContaining(page: Page, needle: string): Promise<number> {
  return page
    .getByTestId('next-message')
    .evaluateAll(
      (nodes, text) => nodes.filter((node) => (node.textContent ?? '').includes(text)).length,
      needle
    )
}

test('desktop next: create the first conversation in a fresh local workspace', async () =>
  runDesktop('empty'))
test('desktop next: local seeded history, list controls, two windows, streaming hold, reconnect, stop and memory', async () =>
  runDesktop('seeded'))
test('desktop next: cold open seeks the last page of 10,000 messages without replay', async () =>
  runDesktop('large'))

async function runDesktop(fixture: 'empty' | 'seeded' | 'large') {
  const tmpRoot = await mkdtemp(join(tmpdir(), 'lody-next-e2e-'))
  const dataDir = join(tmpRoot, 'data')
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const consoleLogPath = join(tmpRoot, 'console.log')
  const seedLogPath = join(tmpRoot, 'seed.log')
  const memoryReportPath = test.info().outputPath('next-memory.json')
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const cdpSessions = new Map<Page, CDPSession>()
  const memoryReport: MemoryReport = { samples: [], windowPeaks: {} }
  let app: ElectronApplication | undefined
  let failed = false
  const sampleMemory = async (stage: string, pages: [string, Page][]) => {
    for (const [label, page] of pages) {
      let cdp = cdpSessions.get(page)
      if (!cdp) {
        cdp = await page.context().newCDPSession(page)
        cdpSessions.set(page, cdp)
      }
      const {
        usedSize: js,
        embedderHeapUsedSize: embedder,
        backingStorageSize: backing
      } = await cdp.send('Runtime.getHeapUsage')
      const bytes = js + embedder + backing
      expect(bytes).toBeGreaterThan(0)
      memoryReport.samples.push({ stage, window: label, js, embedder, backing, bytes })
      memoryReport.windowPeaks[label] = Math.max(memoryReport.windowPeaks[label] ?? 0, bytes)
      expect(bytes, label + ' at ' + stage).toBeLessThan(128 * 1024 * 1024)
    }
  }

  // Sampling never advances a scenario. Wait for product signals in the test,
  // while recording short-lived allocations between those signals as well.
  const watched: [string, Page][] = []
  let sampling: Promise<void> | undefined
  let sampleFailure: unknown
  const monitor = setInterval(() => {
    if (sampling || sampleFailure || !watched.length) return
    sampling = sampleMemory('interval', watched.slice())
      .catch((err: unknown) => {
        sampleFailure = err
      })
      .finally(() => {
        sampling = undefined
      })
  }, 150)
  async function monitorWindow(label: string, page: Page) {
    await sampleMemory('open', [[label, page]])
    watched.push([label, page])
  }
  async function saveMeasurements() {
    clearInterval(monitor)
    await sampling
    await writeFile(memoryReportPath, JSON.stringify(memoryReport, null, 2))
    await attachLogFile('next-memory.json', memoryReportPath, 'application/json')
    console.log(
      '[desktop-next memory peaks]',
      JSON.stringify({
        windowPeaks: memoryReport.windowPeaks,
        samples: memoryReport.samples.length
      })
    )
    if (sampleFailure) throw sampleFailure
  }

  const attachLogFile = async (name: string, filePath: string, contentType: string) => {
    if (!existsSync(filePath)) return
    await test
      .info()
      .attach(name, { path: filePath, contentType })
      .catch(() => {})
  }

  const saveArtifacts = async (prefix: string) => {
    for (const [index, win] of (app?.windows() ?? []).entries()) {
      const shotPath = test.info().outputPath(`${prefix}-${index}.png`)
      await win
        .screenshot({ path: shotPath, timeout: 5000 })
        .then(() => attachLogFile(`${prefix}-${index}.png`, shotPath, 'image/png'))
        .catch(() => {})
    }
    if (existsSync(join(dataDir, 'logs'))) {
      await cp(join(dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true }).catch(
        () => {}
      )
    }
    if (existsSync(consoleLogPath)) {
      await cp(consoleLogPath, test.info().outputPath('console.log')).catch(() => {})
      await attachLogFile('console.log', consoleLogPath, 'text/plain')
    }
    if (existsSync(seedLogPath)) {
      await cp(seedLogPath, test.info().outputPath('seed.log')).catch(() => {})
      await attachLogFile('seed.log', seedLogPath, 'text/plain')
    }
    await writeFile(memoryReportPath, JSON.stringify(memoryReport, null, 2)).catch(() => {})
    await attachLogFile('next-memory.json', memoryReportPath, 'application/json')
  }

  try {
    await mkdir(dataDir, { recursive: true })
    await mkdir(homeDir, { recursive: true })
    await mkdir(profileDir, { recursive: true })

    const seedEnv = buildLocalEnv(homeDir, dataDir, {})
    const seedResult = await execFileAsync(
      process.execPath,
      [
        '--import',
        tsResolveHook,
        nextSeedScript,
        dataDir,
        ...(fixture === 'seeded' ? [] : ['--' + fixture])
      ],
      {
        cwd: repoRoot,
        env: seedEnv,
        timeout: 120000,
        maxBuffer: 16 * 1024 * 1024
      }
    )
    await writeFile(seedLogPath, `STDOUT:\n${seedResult.stdout}\nSTDERR:\n${seedResult.stderr}\n`)
    const workspaceId = await readWorkspaceId(dataDir, seedResult.stdout)

    // Exclude the fixture daemon and its independent correctness checks.
    const trace = async () => {
      const root = join(dataDir, 'logs')
      const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
      const rows = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
      return rows.join('').split('\n').filter(Boolean)
    }
    // The seeder has exited. Keep its logs outside this run, even if a file
    // later rotates or the server picks the same log name on restart.
    const logDir = join(dataDir, 'logs')
    if (existsSync(logDir)) await rename(logDir, join(tmpRoot, 'seed-logs'))
    const localHostPort = await getFreePort()
    const electronEnv = buildLocalEnv(homeDir, dataDir, {
      LODY_E2E_SHOW_WINDOW: '1',
      RUST_LOG:
        'warn,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug',
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
      LODY_ELECTRON_USER_DATA_DIR: profileDir,
      LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
      LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
      LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1'
    })

    app = await _electron.launch({
      executablePath,
      cwd: electronDir,
      env: electronEnv,
      args: [
        ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
          ? ['--no-sandbox', '--disable-dev-shm-usage']
          : []),
        join(electronDir, 'out/main/index.js'),
        '--user-data-dir=' + profileDir,
        '--lang=en-US',
        '--disable-background-networking',
        '--no-proxy-server',
        '--use-mock-keychain',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
      ]
    })

    const ctx = app.context()
    ctx.on('weberror', (err) => {
      pageErrors.push(err.error().message)
    })
    ctx.on('console', (msg) => {
      const text = msg.text()
      if (
        msg.type() === 'error' &&
        /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
      ) {
        reactErrors.push(text)
      }
      void appendFile(consoleLogPath, `[${msg.type()}] ${text}\n`)
    })

    const first = await app.firstWindow()
    await monitorWindow('win-0', first)
    first.on('pageerror', (error) => console.log('Next window error:', error.message))
    first.on('console', (msg) => {
      if (msg.type() === 'error') console.log('Next window error:', msg.text().slice(0, 300))
    })
    first.on('dialog', (dialog) => {
      const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
      void action.catch(() => undefined)
    })

    // 1. Initial screen & connection readiness.
    await expect(first.getByTestId('next-shell')).toBeVisible({ timeout: 30000 })
    await expect(first.getByTestId('next-list')).toBeVisible({ timeout: 30000 })
    await waitForConnection(first, 30000)
    if (fixture === 'empty') {
      await expect(first.getByTestId('next-session')).toHaveCount(0)
      await first.getByTestId('next-new-session').click()
      await first.getByTestId('next-new-title').fill('First conversation')
      await expect(first.getByTestId('next-new-project')).toBeEnabled()
      await first.getByTestId('next-new-project').selectOption({ label: 'sample-repo' })
      await expect(first.getByTestId('next-new-agent')).toBeEnabled()
      await first.getByTestId('next-new-agent').selectOption('cfg-next-scripted-acp')
      await first.getByTestId('next-create').click()
      await expect(first.getByTestId('next-session')).toHaveText(/First conversation/, {
        timeout: 15000
      })
      await expect(first.getByTestId('next-message')).toHaveCount(0)
      // The JSON-encoded UTF-8 input exceeds the frame budget. Failure before
      // dispatch leaves an editable draft and never creates an unknown receipt.
      const oversized = '字'.repeat(22000)
      await first.getByTestId('next-input').fill(oversized)
      await first.getByTestId('next-send').click()
      await expect(first.getByTestId('next-receipt')).toHaveAttribute('data-state', 'rejected')
      await expect(first.getByTestId('next-input')).toHaveValue(oversized)
      await expect(first.getByTestId('next-message')).toHaveCount(0)
      const prompt = '[MARK:first-' + randomUUID() + ']'
      await first.getByTestId('next-input').fill(prompt)
      await first.getByTestId('next-send').click()
      await expect(first.locator('[data-role="assistant"]')).toContainText('Echo: ' + prompt, {
        timeout: 25000
      })
      await expect(first.getByTestId('next-message')).toHaveCount(2)
      await sampleMemory('first-conversation', [['win-0', first]])
      await first.screenshot({ path: test.info().outputPath('created.png') })
      await saveMeasurements()
      expect(pageErrors).toEqual([])
      expect(reactErrors).toEqual([])
      return
    }
    await expect
      .poll(async () => first.getByTestId('next-session').count(), { timeout: 30000 })
      .toBeGreaterThan(0)
    await expect(
      first
        .getByTestId('next-list')
        .getByTestId('next-session')
        .filter({ hasText: ARCHIVED_SESSION_TITLE })
    ).toHaveCount(0)
    const messageCount = fixture === 'large' ? 10_000 : 1_000
    const newest = fixture === 'large' ? 'history-9999' : NEWEST_MARKER
    await expect(first.getByTestId('next-message').last()).toContainText(newest, {
      timeout: 15000
    })
    await sampleMemory('initial', [['win-0', first]])
    await first.screenshot({ path: test.info().outputPath('latest.png') })

    // Bound the whole cold open, including the first live snapshot. A small
    // response alone would miss a sequence of extra reads before first paint.
    const opening = await readVisibleHistory(first)
    expect(opening.texts.map(parseHistoryIndex)).toEqual(
      Array.from({ length: 24 }, (_, i) => messageCount - 24 + i)
    )
    const checkOpeningReads = async () => {
      await expect
        .poll(async () => (await trace()).some((line) => line.includes('Next history seek')))
        .toBe(true)
      const events = (await trace()).filter(
        (line) =>
          line.includes('Desktop Roost index catch-up') ||
          line.includes('Roost full room projection') ||
          line.includes('Next history seek')
      )
      await writeFile(test.info().outputPath('before-scroll.jsonl'), events.join('\n'))
      expect(events).toHaveLength(1)
      const seek = JSON.parse(events[0]!)
      expect(seek.message).toBe('Next history seek')
      expect(seek.fields).toMatchObject({ tail: true, partial: true, limit: 24, read: 24 })
      expect(seek.fields.scanned).toBeLessThanOrEqual(48)
    }
    await checkOpeningReads()
    if (fixture === 'large') {
      await saveMeasurements()
      expect(pageErrors).toEqual([])
      expect(reactErrors).toEqual([])
      return
    }

    const waitForListEvent = async (
      fromLine: number,
      predicate: (event: ListIndexEvent) => boolean
    ): Promise<ListIndexEvent[]> => {
      let events: ListIndexEvent[] = []
      await expect
        .poll(
          async () => {
            events = readListIndexEvents((await trace()).slice(fromLine))
            return events.some(predicate)
          },
          { timeout: 10000 }
        )
        .toBe(true)
      return events
    }

    // 2. Search, archive toggle, sort, and group controls.
    await waitForListEvent(0, (e) => e.rebuild)
    const traceBeforeControls = (await trace()).length
    const search = first.getByTestId('next-search')
    await search.fill(ARCHIVED_SESSION_TITLE)
    await expect
      .poll(
        () => first.getByTestId('next-session').filter({ hasText: ARCHIVED_SESSION_TITLE }).count(),
        { timeout: 15000 }
      )
      .toBe(0)
    await first.getByTestId('next-archived').click()
    await expect(
      first.getByTestId('next-session').filter({ hasText: ARCHIVED_SESSION_TITLE })
    ).toBeVisible({ timeout: 15000 })
    await first.getByTestId('next-archived').click()
    await expect(
      first.getByTestId('next-session').filter({ hasText: ARCHIVED_SESSION_TITLE })
    ).toHaveCount(0)

    await search.fill(SEARCH_SESSION_TITLE)
    await expect(
      first.getByTestId('next-session').filter({ hasText: SEARCH_SESSION_TITLE })
    ).toBeVisible({ timeout: 15000 })
    await expect(
      first.getByTestId('next-session').filter({ hasText: LARGE_HISTORY_TITLE })
    ).toHaveCount(0)
    await search.fill('')

    const sort = first.getByTestId('next-sort')
    const sessions = first.getByTestId('next-session')
    const expectedCreatedFirstPage1 = [
      LARGE_SESSION_ID,
      ...Array.from({ length: 39 }, (_, i) => `next-session-${String(58 - i).padStart(2, '0')}`)
    ]
    const expectedUpdatedFirstPage1 = [
      LARGE_SESSION_ID,
      'next-session-57',
      'next-session-58',
      ...expectedCreatedFirstPage1.slice(3)
    ]
    const expectedNewestFirstPage2 = Array.from(
      { length: 20 },
      (_, i) => `next-session-${String(19 - i).padStart(2, '0')}`
    )
    const expectedTitleAscPage1 = [
      LARGE_SESSION_ID,
      ...Array.from({ length: 39 }, (_, i) => `next-session-${String(i).padStart(2, '0')}`)
    ]
    const expectedProjectGroupPage1 = [
      'next-session-54',
      'next-session-53',
      ...expectedUpdatedFirstPage1.filter(
        (id) => id !== 'next-session-54' && id !== 'next-session-53'
      )
    ]
    const expectedStatusGroupPage1 = [
      'next-session-56',
      'next-session-55',
      ...expectedUpdatedFirstPage1.filter(
        (id) => id !== 'next-session-56' && id !== 'next-session-55'
      )
    ]
    const readSessionIds = async () => (await readSessionRows(first)).map((row) => row.id)

    await expect(sessions).toHaveCount(40)
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedUpdatedFirstPage1)
    const traceBeforePage = (await trace()).length
    await expect(first.getByTestId('next-list-prev')).toBeDisabled()
    await expect(first.getByTestId('next-list-next')).toBeEnabled()
    await first.getByTestId('next-list-next').click()
    await expect(sessions).toHaveCount(20)
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedNewestFirstPage2)
    await expect(first.getByTestId('next-list-prev')).toBeEnabled()
    await expect(first.getByTestId('next-list-next')).toBeDisabled()
    await first.getByTestId('next-list-prev').click()
    await expect(sessions).toHaveCount(40)
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedUpdatedFirstPage1)
    const pageListEvents = await waitForListEvent(
      traceBeforePage,
      (e) => !e.rebuild && e.visited === 0 && e.examined === 0 && e.rows === ACTIVE_SESSION_COUNT
    )
    assertListIndexSlice(pageListEvents, 0)

    await sort.selectOption('title')
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedTitleAscPage1)
    await sort.selectOption('created')
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedCreatedFirstPage1)
    expect(expectedCreatedFirstPage1).not.toEqual(expectedUpdatedFirstPage1)
    await sort.selectOption('updated')
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedUpdatedFirstPage1)

    const group = first.getByTestId('next-group')
    await group.selectOption('project')
    await expect(first.locator('.nx-group-label')).toHaveText(['beta-repo', 'sample-repo'])
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedProjectGroupPage1)
    await group.selectOption('status')
    await expect(first.locator('.nx-group-label')).toHaveText(['Error', 'Idle'])
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedStatusGroupPage1)
    await group.selectOption('none')
    await expect(first.locator('.nx-group-label')).toHaveCount(0)
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedUpdatedFirstPage1)

    const statusFilter = first.getByTestId('next-status-filter')
    await statusFilter.selectOption('error')
    await expect
      .poll(readSessionIds, { timeout: 15000 })
      .toEqual(['next-session-56', 'next-session-55'])
    await statusFilter.selectOption('')
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedUpdatedFirstPage1)
    const traceBeforeBeta = (await trace()).length
    await search.fill('beta')
    await expect
      .poll(readSessionIds, { timeout: 15000 })
      .toEqual(['next-session-54', 'next-session-53'])
    await waitForListEvent(traceBeforeBeta, (e) => !e.rebuild && e.visited === 0 && e.rows === 2)
    const traceBeforeNarrow = (await trace()).length
    await search.fill('beta-repo')
    await expect
      .poll(readSessionIds, { timeout: 15000 })
      .toEqual(['next-session-54', 'next-session-53'])
    const narrowListEvents = await waitForListEvent(
      traceBeforeNarrow,
      (e) => !e.rebuild && e.visited === 0 && e.rows === 2 && e.examined <= 2
    )
    expect(narrowListEvents.every((e) => !e.rebuild && e.visited === 0 && e.examined <= 2)).toBe(
      true
    )
    const traceBeforeRepeatDefault = (await trace()).length
    await search.fill('')
    await expect.poll(readSessionIds, { timeout: 15000 }).toEqual(expectedUpdatedFirstPage1)
    const repeatDefaultEvents = await waitForListEvent(
      traceBeforeRepeatDefault,
      (e) => !e.rebuild && e.visited === 0 && e.examined === 0 && e.rows === ACTIVE_SESSION_COUNT
    )
    assertListIndexSlice(repeatDefaultEvents, 0)
    const controlsListEvents = readListIndexEvents((await trace()).slice(traceBeforeControls))
    for (const event of controlsListEvents) {
      expect(event.rebuild).toBe(false)
      expect(event.visited).toBe(0)
      expect(event.changed).toBe(0)
      expect(event.examined).toBeLessThanOrEqual(ACTIVE_SESSION_COUNT + 1)
    }
    await sampleMemory('filter-sort', [['win-0', first]])

    // 3. Large history: windowed tail load, backward lazy-loading, forward step, jump to latest.
    await search.fill(LARGE_HISTORY_TITLE)
    const largeRow = first
      .getByTestId('next-session')
      .filter({ hasText: LARGE_HISTORY_TITLE })
      .first()
    await expect(largeRow).toBeVisible({ timeout: 15000 })
    const largeSessionId = await largeRow.getAttribute('data-session-id')
    expect(largeSessionId).toBe(LARGE_SESSION_ID)
    await largeRow.click()
    await search.fill('')

    const history = first.getByTestId('next-history')
    await expect(history).toBeVisible({ timeout: 20000 })
    await expect(history.getByText(NEWEST_MARKER, { exact: false }).first()).toBeVisible({
      timeout: 20000
    })
    const initialHistory = await readVisibleHistory(first)
    expect(initialHistory.ids).toHaveLength(24)
    expect(initialHistory.texts.at(-1) ?? '').toContain(NEWEST_MARKER)
    expect(initialHistory.texts.some((t) => t.includes(OLDEST_MARKER))).toBe(false)
    const initialIndexes = initialHistory.texts
      .map(parseHistoryIndex)
      .filter((value): value is number => value !== null)
    for (let i = 1; i < initialIndexes.length; i += 1) {
      expect(initialIndexes[i]!).toBeGreaterThan(initialIndexes[i - 1]!)
    }

    // Hold the tail live through list browsing. An acknowledgement should
    // never start a hidden full pass in the background.
    await checkOpeningReads()
    const olderBtn = first.getByTestId('next-older')
    for (let step = 0; step < 60; step += 1) {
      const current = await readVisibleHistory(first)
      const expectedStart = Math.max(0, 1000 - (step + 1) * 24)
      expect(current.ids.length).toBeLessThanOrEqual(72)
      expect(current.texts.map(parseHistoryIndex)).toEqual(
        Array.from({ length: current.ids.length }, (_, i) => expectedStart + i)
      )
      if (step % 8 === 0) await sampleMemory('history-page-' + step, [['win-0', first]])
      if (expectedStart === 0) break
      await expect(olderBtn).toBeEnabled()
      const prevFirstId = current.ids[0] ?? ''
      if (step === 0) {
        await history.evaluate((el) => {
          el.scrollTop = 0
        })
      } else {
        await olderBtn.click()
      }
      await expect
        .poll(async () => (await readVisibleHistory(first)).ids[0] ?? '', { timeout: 15000 })
        .not.toBe(prevFirstId)
    }

    const oldestWindow = await readVisibleHistory(first)
    expect(oldestWindow.texts.some((t) => t.includes(OLDEST_MARKER))).toBe(true)
    const orderedIndexes = oldestWindow.texts
      .map(parseHistoryIndex)
      .filter((value): value is number => value !== null)
    expect(orderedIndexes.length).toBeGreaterThan(1)
    for (let i = 1; i < orderedIndexes.length; i += 1) {
      expect(orderedIndexes[i]!).toBeGreaterThan(orderedIndexes[i - 1]!)
    }
    await sampleMemory('history-older', [['win-0', first]])

    const newerBtn = first.getByTestId('next-newer')
    await expect(newerBtn).toBeEnabled()
    {
      const prevFirstIdx = orderedIndexes[0]!
      await newerBtn.click()
      await expect
        .poll(
          async () => {
            const after = await readVisibleHistory(first)
            const firstIdx = after.texts
              .map(parseHistoryIndex)
              .find((value): value is number => value !== null)
            return firstIdx ?? -1
          },
          { timeout: 15000 }
        )
        .toBeGreaterThan(prevFirstIdx)
    }

    await first.getByTestId('next-latest').click()
    await expect(history.getByText(NEWEST_MARKER, { exact: false }).first()).toBeVisible({
      timeout: 20000
    })
    const tailAgain = await readVisibleHistory(first)
    expect(tailAgain.texts.some((t) => t.includes(OLDEST_MARKER))).toBe(false)
    await sampleMemory('history-latest', [['win-0', first]])

    // 4. Open a second window on the same session.
    const traceBeforeSecond = (await trace()).length
    const opened = app.waitForEvent('window')
    const openTarget = {
      workspace: workspaceId || 'local',
      sessionId: 'next-session-02'
    }
    await first.evaluate(
      (target) => Reflect.get(window, 'ipc').invoke('app.openWindow', target),
      openTarget
    )
    const second = await opened
    await monitorWindow('win-1', second)
    second.on('dialog', (dialog) => {
      const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
      void action.catch(() => undefined)
    })
    await expect(second.getByTestId('next-shell')).toBeVisible({ timeout: 30000 })
    await waitForConnection(second, 30000)
    const secondHistory = second.getByTestId('next-history')
    // Open a session outside the first list page and page through one
    // escaped multibyte body without downloading it in the header.
    const long = secondHistory.getByTestId('next-message')
    await expect(long).toContainText('long-preview-', { timeout: 15000 })
    await expect(long).not.toContainText('-long-end')
    // Opening the second window's tail (before explicit paging/send/body-more) must not trigger catch-up.
    await expect
      .poll(
        async () =>
          (await trace())
            .slice(traceBeforeSecond)
            .some((line) => line.includes('Next history seek')),
        { timeout: 10000 }
      )
      .toBe(true)
    const secondOpenEvents = (await trace()).slice(traceBeforeSecond)
    expect(
      secondOpenEvents.filter(
        (line) =>
          line.includes('Desktop Roost index catch-up') ||
          line.includes('Roost full room projection')
      )
    ).toEqual([])
    await long.getByTestId('next-body-more').click()
    await expect(long.locator('.nx-message-body')).toHaveText(
      'long-preview-' + '墨🙂"'.repeat(6500) + '-long-end'
    )
    await long.getByTestId('next-body-collapse').click()
    await expect(long).not.toContainText('-long-end')
    await second.getByTestId('next-session').filter({ hasText: LARGE_HISTORY_TITLE }).click()
    await expect(secondHistory.getByText(NEWEST_MARKER, { exact: false }).first()).toBeVisible({
      timeout: 20000
    })
    // The second window shares the default-query list index instead of rebuilding it.
    const secondOpenListEvents = await waitForListEvent(
      traceBeforeSecond,
      (e) => !e.rebuild && e.visited === 0 && e.examined === 0
    )
    assertListIndexSlice(secondOpenListEvents, 0)
    await sampleMemory('two-windows', [
      ['win-0', first],
      ['win-1', second]
    ])

    // Independent page windows and drafts on the same history.
    await Promise.all(
      [first, second].map(async (page, i) => {
        await page.getByTestId('next-input').fill('draft-' + i)
        await page.getByTestId('next-older').click()
        await expect(page.getByTestId('next-message').first()).toContainText('history-0952')
      })
    )
    await first.getByTestId('next-latest').click()
    await expect(first.getByTestId('next-message').first()).toContainText('history-0976')
    await expect(second.getByTestId('next-message').first()).toContainText('history-0952')
    await second.getByTestId('next-latest').click()
    await expect(second.getByTestId('next-message').first()).toContainText('history-0976')
    await expect(first.getByTestId('next-input')).toHaveValue('draft-0')
    await expect(second.getByTestId('next-input')).toHaveValue('draft-1')

    // Opening and paging an idle view must never invoke daemon full-room
    // history projection. A later Agent run is a different operation.
    const seeks = (await trace())
      .filter(
        (line) => line.includes('Next history seek') || line.includes('Roost full room projection')
      )
      .map(
        (line) =>
          JSON.parse(line) as {
            message: string
            fields: { scanned: number; limit: number; partial: boolean; tail: boolean }
          }
      )
    await writeFile(test.info().outputPath('idle-reads.json'), JSON.stringify(seeks, null, 2))
    expect(seeks.map((event) => event.message)).not.toContain('Roost full room projection')
    expect(seeks[0]?.fields).toMatchObject({ tail: true, partial: true, limit: 24, scanned: 48 })
    expect(seeks.some((event) => !event.fields.partial && !event.fields.tail)).toBe(true)
    for (const event of seeks) expect(event.fields.scanned).toBeLessThanOrEqual(48)
    console.log('[next] idle history reads', seeks.length, 'first', seeks[0]?.fields)
    expect(readHistoryAdvancedEvents(await trace())).toEqual([])
    const traceBeforeLive = (await trace()).length

    // Drop the reply only. The real request must reach the real daemon and
    // the renderer must check the original input ID after reconnecting.
    await first.evaluate(() => {
      const send = MessagePort.prototype.postMessage
      MessagePort.prototype.postMessage = function (
        this: MessagePort,
        ...args: Parameters<typeof send>
      ) {
        const packet = args[0]
        if (packet?.params?.command?.payload?.data?.method === 'input/submit') {
          MessagePort.prototype.postMessage = send
          const receive = this.onmessage
          this.onmessage = (event) => {
            if (event.data?.type === 'rpc-response' && event.data.id === packet.id) {
              this.onmessage = receive
              document.documentElement.dataset.replyDropped = 'true'
              return
            }
            receive?.call(this, event)
          }
        }
        return send.apply(this, args)
      }
    })

    // 5. Real scripted-acp streaming hold & release reflected in both windows.
    const holdBarrier = join(tmpRoot, 'hold-' + randomUUID())
    const holdToken = 'next-hold-' + randomUUID()
    const releaseToken = 'next-release-' + randomUUID()
    await first.getByTestId('next-input').fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
    await first.getByTestId('next-send').click()
    await expect.poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    for (const page of [first, second]) {
      const pageHistory = page.getByTestId('next-history')
      await expect(pageHistory.getByText(holdToken, { exact: false }).first()).toBeVisible({
        timeout: 20000
      })
      await expect(pageHistory.getByText('Hold started.', { exact: false }).first()).toBeVisible({
        timeout: 20000
      })
    }
    await expect(first.getByTestId('next-stop')).toBeEnabled({ timeout: 15000 })
    await sampleMemory('hold-streaming', [
      ['win-0', first],
      ['win-1', second]
    ])

    await writeFile(join(holdBarrier, 'release'), releaseToken)
    for (const page of [first, second]) {
      await expect(
        page
          .getByTestId('next-history')
          .getByText(`Hold released: ${releaseToken}`, { exact: false })
      ).toBeVisible({ timeout: 25000 })
    }
    await expect
      .poll(async () => countMessagesContaining(first, holdToken), { timeout: 10000 })
      .toBe(1)
    await expect
      .poll(async () => countMessagesContaining(second, holdToken), { timeout: 10000 })
      .toBe(1)
    await expect(first.locator('html')).toHaveAttribute('data-reply-dropped', 'true')
    await sampleMemory('after-release', [
      ['win-0', first],
      ['win-1', second]
    ])

    // Under the shared default list query, single-session hold/release updates
    // must advance the index incrementally without rebuilding or re-examining it.
    const preReconnectListEvents = await waitForListEvent(
      traceBeforeLive,
      (e) => !e.rebuild && e.visited === 1 && e.examined === 0
    )
    assertListIndexSlice(preReconnectListEvents, 0)
    const traceBeforeReconnect = (await trace()).length

    // 6. Kill utility bridge, wait for reconnect, assert no blind resend, and verify live traffic.
    // Record the transition before killing the bridge. A replacement PID
    // alone could leave either old "connected" label on screen.
    for (const page of [first, second]) {
      await page.getByTestId('next-connection').evaluate((el) => {
        const observer = new MutationObserver(() => {
          if (el.getAttribute('data-state') === 'disconnected') {
            el.setAttribute('data-saw-disconnect', 'yes')
            observer.disconnect()
          }
        })
        observer.observe(el, { attributes: true, attributeFilter: ['data-state'] })
      })
    }
    const bridgePidBefore = await app.evaluate(({ app }) => {
      const helper = app.getAppMetrics().find((item) => item.name?.includes('app-server-bridge'))
      return helper?.pid ?? null
    })
    expect(bridgePidBefore).not.toBeNull()
    process.kill(bridgePidBefore!)

    await expect
      .poll(
        async () => {
          const pid = await app!.evaluate(({ app }) => {
            const helper = app
              .getAppMetrics()
              .find((item) => item.name?.includes('app-server-bridge'))
            return helper?.pid ?? null
          })
          return pid !== null && pid !== bridgePidBefore
        },
        { timeout: 30000 }
      )
      .toBe(true)
    for (const page of [first, second]) {
      await expect(page.getByTestId('next-connection')).toHaveAttribute(
        'data-saw-disconnect',
        'yes',
        { timeout: 30000 }
      )
      await waitForConnection(page)
    }

    for (const page of [first, second]) {
      const pageHistory = page.getByTestId('next-history')
      await expect(pageHistory.getByText(NEWEST_MARKER, { exact: false }).first()).toBeVisible({
        timeout: 20000
      })
      await expect.poll(() => countMessagesContaining(page, holdToken), { timeout: 15000 }).toBe(1)
      await expect
        .poll(() => countMessagesContaining(page, `Hold released: ${releaseToken}`), {
          timeout: 15000
        })
        .toBe(1)
    }

    type AcpEvent = {
      pid: number
      event: string
      session_id?: string
      mode?: string
      marker?: string
      outcome?: string
      stop_reason?: string
    }
    const readAcpEvents = async (): Promise<AcpEvent[]> => {
      const raw = await readFile(join(tmpRoot, 'data-aux', 'scripted-acp-events.jsonl'), 'utf8')
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as AcpEvent)
    }

    await expect(second.getByTestId('next-input')).toHaveValue('draft-1')
    await expect(first.getByTestId('next-receipt')).toHaveAttribute('data-state', 'unknown')
    await first.getByTestId('next-check-receipt').click()
    await expect(first.getByTestId('next-receipt')).toHaveAttribute('data-state', 'confirmed')
    await expect(first.getByTestId('next-input')).toHaveValue('')
    const executions = (await readAcpEvents()).filter(
      (row) => row.event === 'prompt-start' && row.marker === holdToken
    )
    expect(executions).toHaveLength(1)

    // Both windows submit the same logical input after reconnecting. Only
    // the id source is pinned. The SDK, admission and Agent are unchanged.
    const traceBeforePostReconnectTurns = (await trace()).length
    const afterDropToken = 'next-after-drop-' + randomUUID()
    const sharedId = randomUUID()
    const prompt = '[MARK:' + afterDropToken + ']'
    await Promise.all([first, second].map((page) => page.getByTestId('next-input').fill(prompt)))
    await Promise.all(
      [first, second].map((page) =>
        page.getByTestId('next-send').evaluate((button, id) => {
          const next = crypto.randomUUID
          try {
            crypto.randomUUID = () => id
            if (!(button instanceof HTMLButtonElement) || button.disabled)
              throw new Error('send must be enabled')
            button.click()
          } finally {
            crypto.randomUUID = next
          }
        }, sharedId)
      )
    )
    for (const page of [first, second]) {
      await expect(
        page
          .locator('[data-testid="next-message"][data-role="assistant"]')
          .filter({ hasText: 'Echo: ' + prompt })
      ).toBeVisible({ timeout: 25000 })
      await expect(
        page.locator('[data-testid="next-message"][data-role="user"]').filter({ hasText: prompt })
      ).toHaveCount(1)
      await expect(page.getByTestId('next-receipt')).toHaveCount(0)
    }
    expect(
      (await readAcpEvents()).filter(
        (row) => row.event === 'prompt-start' && row.marker === afterDropToken
      )
    ).toHaveLength(1)
    await sampleMemory('after-reconnect', [
      ['win-0', first],
      ['win-1', second]
    ])

    // 7. Cancel an active streaming turn via next-stop without writing a release file.
    const stopBarrier = join(tmpRoot, 'stop-' + randomUUID())
    const stopToken = 'next-stop-' + randomUUID()
    const releasesBeforeStop = await countMessagesContaining(first, 'Hold released:')
    await first.getByTestId('next-input').fill(`[MARK:${stopToken}] [SCRIPTED:HOLD:${stopBarrier}]`)
    await first.getByTestId('next-send').click()
    await expect.poll(() => existsSync(join(stopBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    const stopAcpSessionId = (await readFile(join(stopBarrier, 'entered'), 'utf8')).trim()
    expect(stopAcpSessionId.length).toBeGreaterThan(0)
    const eventsBeforeStop = (await readAcpEvents()).length
    await expect(first.getByTestId('next-stop')).toBeEnabled({ timeout: 15000 })
    await first.getByTestId('next-stop').click()
    await expect(first.getByTestId('next-stop')).toHaveCount(0, { timeout: 25000 })
    await expect
      .poll(
        async () => {
          const afterStop = (await readAcpEvents()).slice(eventsBeforeStop)
          const cancelled = afterStop.some(
            (row) => row.event === 'session-cancel' && row.session_id === stopAcpSessionId
          )
          const ended = afterStop.filter(
            (row) => row.event === 'prompt-end' && row.marker === stopToken
          )
          return cancelled && ended.length === 1 && ended[0]?.stop_reason === 'cancelled'
        },
        { timeout: 25000 }
      )
      .toBe(true)
    const stopEvents = await readAcpEvents()
    expect(
      stopEvents.filter((row) => row.event === 'prompt-start' && row.marker === stopToken)
    ).toHaveLength(1)
    expect(
      stopEvents.filter((row) => row.event === 'prompt-end' && row.marker === stopToken)
    ).toHaveLength(1)
    expect(existsSync(join(stopBarrier, 'release'))).toBe(false)
    expect(await countMessagesContaining(first, 'Hold released:')).toBe(releasesBeforeStop)

    const postStopToken = 'next-post-stop-' + randomUUID()
    await first.getByTestId('next-input').fill(`[MARK:${postStopToken}]`)
    await first.getByTestId('next-send').click()
    for (const page of [first, second]) {
      const pageHistory = page.getByTestId('next-history')
      await expect(pageHistory.getByText(postStopToken, { exact: false }).first()).toBeVisible({
        timeout: 25000
      })
      await expect(
        pageHistory
          .locator('[data-testid="next-message"][data-role="assistant"]')
          .filter({ hasText: `Echo: [MARK:${postStopToken}]` })
          .first()
      ).toBeVisible({ timeout: 25000 })
    }
    await expect
      .poll(
        async () => {
          const events = await readAcpEvents()
          const starts = events.filter(
            (row) => row.event === 'prompt-start' && row.marker === postStopToken
          )
          const ends = events.filter(
            (row) => row.event === 'prompt-end' && row.marker === postStopToken
          )
          return starts.length === 1 && ends.length === 1 && ends[0]?.stop_reason === 'end_turn'
        },
        { timeout: 25000 }
      )
      .toBe(true)
    await expect(first.getByTestId('next-stop')).toHaveCount(0, { timeout: 15000 })
    await sampleMemory('after-stop', [
      ['win-0', first],
      ['win-1', second]
    ])

    // After reconnecting, the shared index rebuilds at most once; subsequent
    // single-session send, stop and reply turns must stay incremental.
    await waitForListEvent(
      traceBeforePostReconnectTurns,
      (e) => !e.rebuild && e.visited === 1 && e.examined === 0
    )
    await expect
      .poll(
        async () =>
          (await trace())
            .slice(traceBeforeLive)
            .some((line) => line.includes('Next history index advanced')),
        { timeout: 10000 }
      )
      .toBe(true)
    const allAfterLive = (await trace()).slice(traceBeforeLive)
    const postReconnectListEvents = readListIndexEvents((await trace()).slice(traceBeforeReconnect))
    assertListIndexSlice(postReconnectListEvents, 1)
    const historyAdvancedEvents = readHistoryAdvancedEvents(allAfterLive)
    expect(historyAdvancedEvents.length).toBeGreaterThan(0)
    console.log('[next] incremental index', {
      secondOpen: secondOpenListEvents.length,
      preList: preReconnectListEvents.length,
      postList: postReconnectListEvents.length,
      postRebuilds: postReconnectListEvents.filter((e) => e.rebuild).length,
      historyAdvanced: historyAdvancedEvents.length
    })

    await first.screenshot({ path: test.info().outputPath('recovered.png') })
    await saveMeasurements()
    expect(pageErrors).toEqual([])
    expect(reactErrors).toEqual([])
  } catch (error) {
    failed = true
    await saveArtifacts('failure')
    throw error
  } finally {
    clearInterval(monitor)
    await sampling
    for (const cdp of cdpSessions.values()) {
      await cdp.detach().catch(() => {})
    }
    if (app) {
      await closeDesktopApp(app).catch((closeError) => {
        if (!failed) throw closeError
      })
    }
    if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    } else if (failed) {
      console.log('[desktop-next] preserved temp root for inspection:', tmpRoot)
    }
  }
}
