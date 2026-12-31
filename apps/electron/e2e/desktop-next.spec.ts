import { checkNextWorkspaceTools } from './next-workspace-tools'
import { checkNextSettings } from './next-settings'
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
import { verifyAgentSettings } from './next-agents'
import { verifyAttachments } from './next-attachments'
import { verifyNextPendingCreate } from './next-pending-create'
import { verifyNewSessionDraft } from './next-composer'
import { verifyNextProvider } from './next-provider'
import { exerciseDrafts } from './next-drafts'
import { verifyNextPermission } from './next-permission'
import { verifyNextInstance } from './next-instance'
import { writeAtomic } from './next-fs'
import { verifyNextDaily } from './next-daily'
import { verifyNextRelations } from './next-relations'
import { verifyNextAutomation } from './next-automation'
import { verifyNextBots } from './next-bots'
import { verifyNextSessionTarget } from './next-session-target'
import { verifyNextProjectFilter, verifyNextSearchArrowDown } from './next-project-filter'
import { verifyNextWorkflow } from './next-workflow'
import { verifyNextAssets } from './next-assets'
import { verifyNextQuotes } from './next-quotes'
import { verifyNextProposal } from './next-proposal'
import { verifyNextSearch } from './next-search'
import { verifyNextOrganize } from './next-organize'
import { verifyNextBranch, verifyNextRichEdit } from './next-branch'
import { verifyNextDiff } from './next-diff'
import { verifyNextProjectWorktrees, verifyNextRepository } from './next-repository'
import { verifyNextPreferences } from './next-preferences'
import { verifyNextCatalog } from './next-catalog'
import { verifyNextInbox } from './next-inbox'
import { verifyNextServices } from './next-services'
import { verifyNextFileMention, verifyNextFiles } from './next-files'
import { verifyNextProjectDialog } from './next-project-dialog'
import { verifyNextQueueEdit } from './next-queue-edit'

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
const MANAGE_SESSION_ID = 'next-session-58'
const MANAGE_SESSION_TITLE = 'Session 58'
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

function readSeedField(
  seedStdout: string,
  field: 'repoDir' | 'automationWaitId' | 'projectId'
): string {
  const start = seedStdout.indexOf('{')
  const end = seedStdout.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(seedStdout.slice(start, end + 1)) as Record<string, unknown>
      const value = parsed[field]
      if (typeof value === 'string') return value
    } catch {
      // Fall through to empty string.
    }
  }
  return ''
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

async function verifyRealRevocationAndManualReconnect(
  first: Page,
  second: Page,
  dataDir: string,
  workspaceId: string
): Promise<void> {
  const catalogPath = join(dataDir, 'workspace-catalog.json')
  const originalCatalog = await readFile(catalogPath)
  const parsed = JSON.parse(originalCatalog.toString('utf8')) as {
    workspaces?: Array<Record<string, unknown>>
  }
  const rows = parsed.workspaces
  if (!Array.isArray(rows)) throw new Error('workspace-catalog.json missing workspaces array')
  const target = rows.find((row) => row.workspaceId === workspaceId && row.state === 'active')
  if (!target) throw new Error(`active workspace ${workspaceId} missing from catalog`)

  const revokedPayload = JSON.stringify(
    {
      ...parsed,
      workspaces: rows.map((row) =>
        row.workspaceId === workspaceId ? { ...row, state: 'archived' } : row
      )
    },
    null,
    2
  )

  let restored = false
  try {
    // Open the connection panel and confirm healthy owner access BEFORE revoking
    // the catalog so we never race against a disappearing refresh button.
    const panel = first.getByTestId('next-connection-panel')
    if (!(await panel.isVisible())) {
      await first.getByTestId('next-connection-toggle').click()
    }
    await expect(panel.getByTestId('next-workspace-access')).toHaveText(/Owner|所有者/, {
      timeout: 10000
    })
    await expect(panel.getByTestId('next-connection-refresh')).toBeVisible({ timeout: 10000 })

    await writeAtomic(catalogPath, revokedPayload)

    // Rely on the active watch's real 5s Host::verify() interval (watch.rs)
    // to revoke the owner group with Notice::Invalidated across both windows.
    for (const page of [first, second]) {
      const conn = page.getByTestId('next-connection')
      await expect(conn).toHaveAttribute('data-state', 'disconnected', { timeout: 15000 })
      await expect(conn).toHaveAttribute('data-reason', 'revoked', { timeout: 15000 })
      await expect(page.getByTestId('next-session')).toHaveCount(0)
      await expect(page.getByTestId('next-history')).toHaveCount(0)
    }

    await expect(panel.getByTestId('next-disconnect-reason')).toBeVisible()
    await expect(panel.getByTestId('next-revoked-notice')).toBeVisible()
    await expect(panel.getByTestId('next-workspace-access')).toHaveCount(0)
    await expect(panel.getByTestId('next-connection-refresh')).toHaveCount(0)

    // Observe real state transitions after revocation (no fixed sleep; automatic
    // backoff suppression is also unit-tested in connection-status.test.mjs).
    // Click the real next-reconnect button inside the same closure as the local
    // MutationObserver so no DOM expando property or attribute is leaked.
    const failedAttempt = await first.getByTestId('next-connection').evaluate(
      (el) =>
        new Promise<{ sawConnecting: boolean; state: string | null; reason: string | null }>(
          (resolve, reject) => {
            const button = el.querySelector<HTMLButtonElement>('[data-testid="next-reconnect"]')
            if (!button) {
              reject(new Error('Missing next-reconnect button'))
              return
            }
            let sawConnecting = false
            const done = () => {
              observer.disconnect()
              clearTimeout(timer)
            }
            const observer = new MutationObserver(() => {
              const state = el.getAttribute('data-state')
              const reason = el.getAttribute('data-reason')
              if (state === 'connecting') {
                sawConnecting = true
                return
              }
              if (sawConnecting && state === 'disconnected' && reason !== null) {
                done()
                resolve({ sawConnecting, state, reason })
              }
            })
            const timer = setTimeout(() => {
              done()
              reject(new Error('Timed out waiting for rejected manual reconnect'))
            }, 15_000)
            observer.observe(el, {
              attributes: true,
              attributeFilter: ['data-state', 'data-reason']
            })
            button.click()
          }
        )
    )
    expect(failedAttempt).toEqual({
      sawConnecting: true,
      state: 'disconnected',
      reason: 'revoked'
    })
    await expect(second.getByTestId('next-connection')).toHaveAttribute(
      'data-state',
      'disconnected'
    )
    await expect(second.getByTestId('next-connection')).toHaveAttribute('data-reason', 'revoked')
    // next-reconnect sits outside popover="auto", so clicking it light-dismisses
    // the panel; reopen explicitly before asserting panel contents.
    if (!(await panel.isVisible())) {
      await first.getByTestId('next-connection-toggle').click()
    }
    await expect(panel.getByTestId('next-disconnect-reason')).toBeVisible()
    await expect(panel.getByTestId('next-revoked-notice')).toBeVisible()
    await expect(panel.getByTestId('next-workspace-access')).toHaveCount(0)
    await expect(first.getByTestId('next-session')).toHaveCount(0)

    // Restore original catalog authorization and explicitly reconnect both windows.
    await writeAtomic(catalogPath, originalCatalog)
    restored = true
    for (const page of [first, second]) {
      await page.getByTestId('next-reconnect').click()
      await waitForConnection(page)
      await expect(page.getByTestId('next-connection')).not.toHaveAttribute('data-reason', /.+/)
      await expect
        .poll(() => page.getByTestId('next-session').count(), { timeout: 20000 })
        .toBeGreaterThan(0)
    }

    if (!(await panel.isVisible())) {
      await first.getByTestId('next-connection-toggle').click()
    }
    await expect(panel.getByTestId('next-workspace-access')).toHaveText(/Owner|所有者/, {
      timeout: 15000
    })
    await first.keyboard.press('Escape')
  } finally {
    if (!restored) {
      await writeAtomic(catalogPath, originalCatalog).catch(() => {})
    }
  }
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
  catalog: boolean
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
      catalog: fields.catalog === true,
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
    // Catalog updates include the archived seed. Default views omit it.
    expect(event.rows).toBe(ACTIVE_SESSION_COUNT + Number(event.catalog))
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
test('desktop next: rename, archive and unarchive persist across windows and restart', async () =>
  runDesktop('manage'))
test('desktop next: queue, refresh, reorder, withdraw, stop, steer and interrupt-and-send', async () =>
  runDesktop('s3'))
test('desktop next: real approval and stale decisions across windows', async () =>
  runDesktop('permissions'))
test('desktop next: stale termination and failure acknowledgement across windows', async () =>
  runDesktop('instance'))
test('desktop next: two windows edit a daily outline', async () => runDesktop('daily'))
test('desktop next: bounded message search, labels and related sessions', async () =>
  runDesktop('find'))
test('desktop next: repository and scoped change review', async () => runDesktop('review'))
test('desktop next: local preferences and agent extensions', async () => runDesktop('prefs'))
test('desktop next: per-window drafts, project dialog and local files workflow', async () =>
  runDesktop('tools'))

test('desktop next: first-run directory selection and bundled provider setup', async () =>
  runDesktop('blank'))

type AcpEvent = {
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
  outcome?: string
  stop_reason?: string
}

async function readAcpEvents(tmpRoot: string): Promise<AcpEvent[]> {
  const raw = await readFile(join(tmpRoot, 'data-aux', 'scripted-acp-events.jsonl'), 'utf8')
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AcpEvent)
}

async function runDesktop(
  fixture:
    | 'empty'
    | 'seeded'
    | 'large'
    | 'manage'
    | 's3'
    | 'permissions'
    | 'instance'
    | 'daily'
    | 'find'
    | 'review'
    | 'prefs'
    | 'tools'
    | 'blank'
) {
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

    const pairedFixture = fixture === 'permissions' || fixture === 'instance'
    const toolsFixture =
      pairedFixture || ['prefs', 'review', 'find', 'daily', 'tools'].includes(fixture)
    const seedEnv = buildLocalEnv(
      homeDir,
      dataDir,
      fixture === 'seeded' ? { LODY_SCRIPTED_NEXT_OPTIONS: '1' } : {}
    )
    const seedResult = await execFileAsync(
      process.execPath,
      [
        '--import',
        tsResolveHook,
        nextSeedScript,
        dataDir,
        ...(fixture === 'seeded' ||
        fixture === 'manage' ||
        fixture === 's3' ||
        (toolsFixture && fixture !== 'prefs' && fixture !== 'find')
          ? []
          : ['--' + fixture])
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

    const mainEntry = join(electronDir, 'out/main/index.js')
    const badgeProbePath = fixture === 'manage' ? join(tmpRoot, 'badge-probe.cjs') : null
    if (badgeProbePath) {
      await writeFile(
        badgeProbePath,
        [
          "const { app, BrowserWindow, ipcMain } = require('electron')",
          'app.setAppPath(process.env.LODY_BADGE_PROBE_APP_PATH)',
          'const osCalls = []',
          'const ipcCalls = []',
          'globalThis.__lodyBadgeSpy = osCalls',
          'globalThis.__lodyBadgeIpcSpy = ipcCalls',
          'const origCount = app.setBadgeCount.bind(app)',
          'app.setBadgeCount = (count) => {',
          '  osCalls.push(count ?? 0)',
          '  return origCount(count)',
          '}',
          "if (process.platform === 'darwin' && app.dock) {",
          '  const origDock = app.dock.setBadge.bind(app.dock)',
          '  app.dock.setBadge = (text) => {',
          "    osCalls.push(text === '' ? 0 : Number.parseInt(text, 10))",
          '    return origDock(text)',
          '  }',
          '}',
          'const origHandle = ipcMain.handle.bind(ipcMain)',
          'ipcMain.handle = (channel, handler) =>',
          '  origHandle(channel, (event, ...args) => {',
          "    if (channel === 'app.setWindowBadge') {",
          '      const win = BrowserWindow.fromWebContents(event.sender)',
          '      ipcCalls.push({ windowId: win ? win.id : null, badge: args[0] })',
          '    }',
          '    return handler(event, ...args)',
          '  })',
          'require(process.env.LODY_BADGE_PROBE_MAIN)',
          ''
        ].join('\n')
      )
    }
    const readBadgeSpy = async (
      target: ElectronApplication
    ): Promise<{
      openIds: number[]
      os: number[]
      ipc: { windowId: number | null; badge: { unread: number; waiting: number } }[]
    }> =>
      target.evaluate(({ BrowserWindow }) => {
        const g = globalThis as Record<string, unknown>
        const openIds = BrowserWindow.getAllWindows()
          .filter((win) => !win.isDestroyed())
          .map((win) => win.id)
        const os = Array.isArray(g.__lodyBadgeSpy) ? (g.__lodyBadgeSpy as number[]).slice() : []
        const ipc = Array.isArray(g.__lodyBadgeIpcSpy)
          ? (
              g.__lodyBadgeIpcSpy as {
                windowId: number | null
                badge: { unread: number; waiting: number }
              }[]
            ).slice()
          : []
        return { openIds, os, ipc }
      })
    const expectBadge = async (
      target: ElectronApplication,
      expectedUnread: number,
      expectedWindows: number,
      timeout = 15000
    ): Promise<void> => {
      await expect
        .poll(
          async () => {
            const { openIds, os, ipc } = await readBadgeSpy(target)
            if (openIds.length !== expectedWindows) return false
            if (ipc.some((entry) => entry.windowId === null)) return false
            const byWindow = new Map<number, { unread: number; waiting: number }>()
            for (const entry of ipc) {
              byWindow.set(entry.windowId!, entry.badge)
            }
            const windowsOk = openIds.every((id) => {
              const latest = byWindow.get(id)
              return latest?.unread === expectedUnread && latest?.waiting === 0
            })
            const osOk = process.platform === 'win32' || os.at(-1) === expectedUnread
            return windowsOk && osOk
          },
          { timeout }
        )
        .toBe(true)
    }
    const launchDesktopApp = async (): Promise<ElectronApplication> => {
      const launched = await _electron.launch({
        executablePath,
        cwd: electronDir,
        env: badgeProbePath
          ? {
              ...electronEnv,
              LODY_BADGE_PROBE_APP_PATH: electronDir,
              LODY_BADGE_PROBE_MAIN: mainEntry
            }
          : electronEnv,
        args: [
          ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
            ? ['--no-sandbox', '--disable-dev-shm-usage']
            : []),
          badgeProbePath ?? mainEntry,
          '--user-data-dir=' + profileDir,
          '--lang=en-US',
          '--disable-background-networking',
          '--no-proxy-server',
          '--use-mock-keychain',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
        ]
      })
      const ctx = launched.context()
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
      return launched
    }
    const attachWindowGuards = (page: Page) => {
      page.on('pageerror', (error) => console.log('Next window error:', error.message))
      page.on('console', (msg) => {
        if (msg.type() === 'error') console.log('Next window error:', msg.text().slice(0, 300))
      })
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
    }

    app = await launchDesktopApp()
    const first = await app.firstWindow()
    await monitorWindow('win-0', first)
    attachWindowGuards(first)

    // 1. Initial screen & connection readiness.
    await expect(first.getByTestId('next-shell')).toBeVisible({ timeout: 30000 })
    await expect(first.getByTestId('next-list')).toBeVisible({ timeout: 30000 })
    await waitForConnection(first, 30000)
    if (fixture === 'blank') {
      await first.getByTestId('next-new-session').click()
      await verifyNextProvider(first, app, readSeedField(seedResult.stdout, 'repoDir'))
      await saveMeasurements()
      expect(pageErrors).toEqual([])
      expect(reactErrors).toEqual([])
      return
    }
    if (fixture === 'empty') {
      // Chromium's network hint and the local service are independent. A
      // fresh status read over the real bridge must still work while offline.
      await first.getByTestId('next-connection-toggle').click()
      const panel = first.getByTestId('next-connection-panel')
      await expect(panel.getByTestId('next-workspace-access')).toHaveText(/Owner|所有者/)
      await expect(panel.getByTestId('next-workspace-permissions')).toHaveText(
        /Read and write|可读写/
      )
      await app.context().setOffline(true)
      try {
        await expect(panel.getByTestId('next-device-network')).toHaveText(/Offline|离线/)
        await panel.getByTestId('next-connection-refresh').click()
        await expect(panel.getByTestId('next-workspace-meta')).toHaveText(/Ready|就绪/)
        await expect(panel.getByTestId('next-local-agent')).toHaveText(/Running|运行中/)
        // The local service already recorded this window's own handshake.
        const toggle = panel.getByTestId('next-diagnostics-toggle')
        await toggle.click()
        const diagnostics = panel.getByTestId('next-diagnostics-panel')
        await expect(diagnostics.getByTestId('next-diagnostics-windows')).toHaveText(/^[1-9]\d*$/)
        await expect(diagnostics.getByTestId('next-diagnostics-count')).toHaveText(/^[1-9]\d*$/)
        await expect(diagnostics).toContainText('handshake:connection_ready')
        await panel.getByTestId('next-diagnostics-refresh').click()
        await expect(diagnostics).toHaveAttribute('aria-busy', 'false')
        await expect(diagnostics.getByTestId('next-diagnostics-error')).toHaveCount(0)
        await toggle.click()
        await expect(diagnostics).toHaveCount(0)
        await waitForConnection(first)
      } finally {
        await app.context().setOffline(false)
      }
      await first.keyboard.press('Escape')
      await expect(panel).toBeHidden()
      await expect(first.getByTestId('next-session')).toHaveCount(0)
      await verifyNextProjectWorktrees(first, readSeedField(seedResult.stdout, 'projectId'))
      await first.getByTestId('next-new-session').click()
      await first.getByTestId('next-new-title').fill('First conversation')
      await expect(first.getByTestId('next-new-project')).toBeEnabled()
      await verifyNewSessionDraft(first)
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
      // A delayed creation acknowledgement must keep the auto-selected
      // conversation and its draft live after composer cleanup.
      await expect(first.getByTestId('next-new-title')).toHaveCount(0)
      await expect(first.getByTestId('next-input')).toHaveValue(oversized)
      const prompt = '[MARK:first-' + randomUUID() + ']'
      await first.getByTestId('next-input').fill(prompt)
      await first.getByTestId('next-send').click()
      await expect(first.locator('[data-role="assistant"]')).toContainText('Echo: ' + prompt, {
        timeout: 25000
      })
      await expect(first.getByTestId('next-message')).toHaveCount(2)
      await verifyNextQuotes(first)
      await verifyAttachments(first, tmpRoot)
      await verifyNextPendingCreate(
        first,
        app,
        dataDir,
        workspaceId,
        readSeedField(seedResult.stdout, 'projectId')
      )
      await sampleMemory('first-conversation', [['win-0', first]])
      await first.screenshot({ path: test.info().outputPath('created.png') })
      await saveMeasurements()
      expect(pageErrors).toEqual([])
      expect(reactErrors).toEqual([])
      return
    }
    if (fixture === 's3') {
      const readQueueMarkers = async () =>
        first.getByTestId('next-queue-item').evaluateAll((nodes) =>
          nodes.map((node) => {
            const match = (node.textContent ?? '').match(/\[MARK:([^\]]+)\]/)
            return {
              id: node.getAttribute('data-queue-item-id') ?? '',
              marker: match ? match[1]! : ''
            }
          })
        )
      const startHoldTurn = async (tag: string) => {
        const barrier = join(tmpRoot, `s3-${tag}-` + randomUUID())
        const marker = `s3-${tag}-` + randomUUID()
        await first.getByTestId('next-input').fill(`[MARK:${marker}] [SCRIPTED:HOLD:${barrier}]`)
        await first.getByTestId('next-send').click()
        await expect.poll(() => existsSync(join(barrier, 'entered')), { timeout: 30000 }).toBe(true)
        const acpSessionId = (await readFile(join(barrier, 'entered'), 'utf8')).trim()
        expect(acpSessionId.length).toBeGreaterThan(0)
        await expect(first.getByTestId('next-send-modes')).toBeVisible({ timeout: 15000 })
        await expect(first.getByTestId('next-stop')).toBeEnabled({ timeout: 15000 })
        return { barrier, marker, acpSessionId }
      }
      const waitCancelled = async (acpSessionId: string, marker: string, since: number) => {
        await expect
          .poll(
            async () => {
              const events = (await readAcpEvents(tmpRoot)).slice(since)
              const cancelled = events.some(
                (row) => row.event === 'session-cancel' && row.session_id === acpSessionId
              )
              const ended = events.filter(
                (row) => row.event === 'prompt-end' && row.marker === marker
              )
              return cancelled && ended.length === 1 && ended[0]?.stop_reason === 'cancelled'
            },
            { timeout: 25000 }
          )
          .toBe(true)
      }

      await expect(first.getByTestId('next-message').last()).toContainText(NEWEST_MARKER, {
        timeout: 20000
      })
      await expect(first.getByTestId('next-queue-toggle')).toBeVisible({ timeout: 15000 })

      // 1. Hold turn 1, enqueue two inputs, refresh, reorder, withdraw both, then stop.
      const hold1 = await startHoldTurn('hold1')
      await expect(first.getByTestId('next-mode-queue')).toHaveAttribute('aria-pressed', 'true')
      const q1Token = 's3-q1-' + randomUUID()
      const q2Token = 's3-q2-' + randomUUID()
      for (const token of [q1Token, q2Token]) {
        await first.getByTestId('next-input').fill(`[MARK:${token}]`)
        await first.getByTestId('next-send').click()
        await expect(first.getByTestId('next-input')).toHaveValue('', { timeout: 15000 })
      }
      await first.getByTestId('next-queue-toggle').click()
      await expect(first.getByTestId('next-queue-panel')).toBeVisible({ timeout: 15000 })
      await first.getByTestId('next-queue-refresh').click()
      await expect
        .poll(async () => (await readQueueMarkers()).map((r) => r.marker), {
          timeout: 15000
        })
        .toEqual([q1Token, q2Token])

      const q2Row = first.getByTestId('next-queue-item').filter({ hasText: q2Token })
      await expect(q2Row.getByTestId('next-queue-move-up')).toBeEnabled({ timeout: 15000 })
      await q2Row.getByTestId('next-queue-move-up').click()
      await expect
        .poll(async () => (await readQueueMarkers()).map((r) => r.marker), {
          timeout: 15000
        })
        .toEqual([q2Token, q1Token])
      await first.getByTestId('next-queue-refresh').click()
      await expect
        .poll(async () => (await readQueueMarkers()).map((r) => r.marker), {
          timeout: 15000
        })
        .toEqual([q2Token, q1Token])

      await first
        .getByTestId('next-queue-item')
        .filter({ hasText: q1Token })
        .getByTestId('next-queue-withdraw')
        .click()
      await expect
        .poll(async () => (await readQueueMarkers()).map((r) => r.marker), {
          timeout: 15000
        })
        .toEqual([q2Token])
      await first.getByTestId('next-queue-refresh').click()
      await expect
        .poll(async () => (await readQueueMarkers()).map((r) => r.marker), {
          timeout: 15000
        })
        .toEqual([q2Token])

      await first
        .getByTestId('next-queue-item')
        .filter({ hasText: q2Token })
        .getByTestId('next-queue-withdraw')
        .click()
      await expect(first.getByTestId('next-queue-item')).toHaveCount(0, { timeout: 15000 })
      await first.getByTestId('next-queue-refresh').click()
      await expect(first.getByTestId('next-queue-item')).toHaveCount(0, { timeout: 15000 })

      const eventsBeforeStop1 = (await readAcpEvents(tmpRoot)).length
      await first.getByTestId('next-stop').click()
      await expect(first.getByTestId('next-stop')).toHaveCount(0, { timeout: 25000 })
      await waitCancelled(hold1.acpSessionId, hold1.marker, eventsBeforeStop1)
      expect(existsSync(join(hold1.barrier, 'release'))).toBe(false)
      const afterStop1Events = await readAcpEvents(tmpRoot)
      for (const token of [q1Token, q2Token]) {
        expect(
          afterStop1Events.filter((row) => row.event === 'prompt-start' && row.marker === token)
        ).toHaveLength(0)
        expect(await countMessagesContaining(first, token)).toBe(0)
      }

      // 2. Steer into active turn 2 without starting a second turn.
      const hold2 = await startHoldTurn('hold2')
      const steerToken = 's3-steer-' + randomUUID()
      await first.getByTestId('next-mode-steer').click()
      await expect(first.getByTestId('next-mode-steer')).toHaveAttribute('aria-pressed', 'true')
      await first.getByTestId('next-input').fill(`[MARK:${steerToken}]`)
      await first.getByTestId('next-send').click()
      await expect
        .poll(
          async () =>
            (await readAcpEvents(tmpRoot)).some(
              (row) =>
                row.event === 'session-steer' &&
                row.marker === steerToken &&
                row.outcome === 'injected'
            ),
          { timeout: 25000 }
        )
        .toBe(true)
      await expect(
        first
          .getByTestId('next-history')
          .getByText(`Steered: [MARK:${steerToken}]`, { exact: false })
      ).toBeVisible({ timeout: 20000 })
      expect(
        (await readAcpEvents(tmpRoot)).filter(
          (row) => row.event === 'prompt-start' && row.marker === steerToken
        )
      ).toHaveLength(0)
      const releaseToken2 = 's3-rel-' + randomUUID()
      await writeAtomic(join(hold2.barrier, 'release'), releaseToken2)
      await expect(
        first
          .getByTestId('next-history')
          .getByText(`Hold released: ${releaseToken2}`, { exact: false })
      ).toBeVisible({ timeout: 25000 })
      await expect(first.getByTestId('next-stop')).toHaveCount(0, { timeout: 15000 })

      // 3. Interrupt-and-send cancels turn 3 and executes the replacement turn once.
      const hold3 = await startHoldTurn('hold3')
      const interruptToken = 's3-int-' + randomUUID()
      const eventsBeforeInterrupt = (await readAcpEvents(tmpRoot)).length
      await first.getByTestId('next-mode-interrupt').click()
      await expect(first.getByTestId('next-mode-interrupt')).toHaveAttribute('aria-pressed', 'true')
      await first.getByTestId('next-input').fill(`[MARK:${interruptToken}]`)
      await first.getByTestId('next-send').click()
      await waitCancelled(hold3.acpSessionId, hold3.marker, eventsBeforeInterrupt)
      expect(existsSync(join(hold3.barrier, 'release'))).toBe(false)
      await expect(
        first
          .locator('[data-testid="next-message"][data-role="assistant"]')
          .filter({ hasText: `Echo: [MARK:${interruptToken}]` })
          .first()
      ).toBeVisible({ timeout: 25000 })
      await expect
        .poll(
          async () => {
            const events = await readAcpEvents(tmpRoot)
            const starts = events.filter(
              (row) => row.event === 'prompt-start' && row.marker === interruptToken
            )
            const ends = events.filter(
              (row) => row.event === 'prompt-end' && row.marker === interruptToken
            )
            return starts.length === 1 && ends.length === 1 && ends[0]?.stop_reason === 'end_turn'
          },
          { timeout: 25000 }
        )
        .toBe(true)
      await expect(first.getByTestId('next-stop')).toHaveCount(0, { timeout: 15000 })

      // 4. Edit a queued draft (cancel, save, refresh) and verify Rust executes the edited text once.
      await verifyNextQueueEdit({
        page: first,
        startHoldTurn,
        readQueueMarkers,
        readAcpEvents: () => readAcpEvents(tmpRoot),
        countMessagesContaining: (needle) => countMessagesContaining(first, needle)
      })

      await sampleMemory('s3-done', [['win-0', first]])
      await saveMeasurements()
      expect(pageErrors).toEqual([])
      expect(reactErrors).toEqual([])
      return
    }
    if (toolsFixture) {
      const openSessionWindow = async (sessionId: string): Promise<Page> => {
        const openingWin = app!.waitForEvent('window')
        await first.evaluate(
          (target) => Reflect.get(window, 'ipc').invoke('app.openWindow', target),
          { workspace: workspaceId || 'local', sessionId }
        )
        const win = await openingWin
        attachWindowGuards(win)
        await expect(win.getByTestId('next-shell')).toBeVisible({ timeout: 30000 })
        await waitForConnection(win, 30000)
        return win
      }
      const repoDir = readSeedField(seedResult.stdout, 'repoDir')
      expect(repoDir, 'seed stdout must include repoDir').toBeTruthy()
      expect(existsSync(repoDir), `seeded repoDir must exist: ${repoDir}`).toBe(true)

      await expect(first.getByTestId('next-session')).toHaveCount(40, { timeout: 30000 })
      await expect(first.getByTestId('next-message').last()).toContainText(NEWEST_MARKER, {
        timeout: 15000
      })

      if (pairedFixture) {
        const second = await openSessionWindow(LARGE_SESSION_ID)
        await expect(second.getByTestId('next-message').last()).toContainText(NEWEST_MARKER)
        if (fixture === 'instance') {
          await verifyNextInstance(first, second, tmpRoot, () => readAcpEvents(tmpRoot))
        } else {
          await verifyNextPermission(first, second)
        }
        await second.close()
        await sampleMemory(`${fixture}-done`, [['win-0', first]])
        await saveMeasurements()
        expect(pageErrors).toEqual([])
        expect(reactErrors).toEqual([])
        return
      }

      if (fixture === 'daily') {
        const other = await openSessionWindow(LARGE_SESSION_ID)
        await verifyNextDaily(first, other)
        await other.close()
        await sampleMemory('daily-done', [['win-0', first]])
        await saveMeasurements()
        expect(pageErrors).toEqual([])
        expect(reactErrors).toEqual([])
        return
      }

      if (fixture === 'find') {
        await verifyNextProposal(first)
        await verifyNextAssets(first)
        await verifyNextSearch(first)
        await verifyNextOrganize(first)
        await verifyNextRelations(first)
        await verifyNextBranch(first)
        const rich = await openSessionWindow('next-session-58')
        await verifyNextRichEdit(rich)
        await rich.close()
        await sampleMemory('find-done', [['win-0', first]])
        await saveMeasurements()
        expect(pageErrors).toEqual([])
        expect(reactErrors).toEqual([])
        return
      }

      if (fixture === 'review') {
        await verifyNextDiff(first)
        await verifyNextRepository(first)
        await sampleMemory('review-done', [['win-0', first]])
        await saveMeasurements()
        expect(pageErrors).toEqual([])
        expect(reactErrors).toEqual([])
        return
      }

      if (fixture === 'prefs') {
        const projectId = readSeedField(seedResult.stdout, 'projectId')
        expect(projectId).toBeTruthy()
        await verifyNextPreferences(first, projectId)
        await verifyNextCatalog(first)
        await verifyNextInbox(first)
        const waitId = readSeedField(seedResult.stdout, 'automationWaitId')
        expect(waitId).toBeTruthy()
        const other = await openSessionWindow(LARGE_SESSION_ID)
        await expect(other.getByTestId('next-message').last()).toContainText(NEWEST_MARKER)
        await verifyNextAutomation(first, other, waitId)
        await verifyNextBots(first)
        await verifyNextWorkflow(first)
        await sampleMemory('prefs-done', [['win-0', first]])
        await saveMeasurements()
        expect(pageErrors).toEqual([])
        expect(reactErrors).toEqual([])
        return
      }

      // 1. Per-window in-memory draft retention and discard on close.
      const secondary = await openSessionWindow(LARGE_SESSION_ID)
      await sampleMemory('tools-draft-open', [['win-draft', secondary]])
      const fresh = await exerciseDrafts(secondary, openSessionWindow)
      await sampleMemory('tools-draft-fresh', [['win-draft-fresh', fresh]])
      await verifyNextServices(first, fresh)
      await fresh.close()

      // 2. Native project chooser cancel/add/duplicate/missing-path safety.
      const projectsTrigger = first.getByTestId('next-tool-projects')
      const toolDialog = first.getByTestId('next-workspace-tool')
      await projectsTrigger.click()
      await expect(toolDialog).toBeVisible({ timeout: 15000 })
      await expect(toolDialog).toHaveAttribute('data-tool', 'projects')
      try {
        await verifyNextProjectDialog(first, app, tmpRoot)
      } finally {
        await first.keyboard.press('Escape').catch(() => {})
      }
      await expect(toolDialog).toHaveCount(0, { timeout: 5000 })
      await expect
        .poll(() => projectsTrigger.evaluate((el) => document.activeElement === el))
        .toBe(true)

      // 3. Local file browsing, pagination, search, save, conflict, guard and >100 KiB edit.
      await verifyNextFiles(first, repoDir)
      await verifyNextFileMention(first, repoDir)
      await sampleMemory('tools-done', [['win-0', first]])
      await first.screenshot({ path: test.info().outputPath('tools.png') })
      await saveMeasurements()
      expect(pageErrors).toEqual([])
      expect(reactErrors).toEqual([])
      return
    }
    if (fixture === 'manage') {
      const sessionRow = (page: Page) =>
        page.locator(`[data-testid="next-session"][data-session-id="${MANAGE_SESSION_ID}"]`)
      const sessionActions = (page: Page) =>
        page.locator(`[data-testid="next-session-actions"][data-session-id="${MANAGE_SESSION_ID}"]`)
      const readIds = async (page: Page) => (await readSessionRows(page)).map((row) => row.id)
      const openSessionWindow = async (host: Page, label: string): Promise<Page> => {
        const row = sessionRow(host)
        await expect(row).toBeVisible({ timeout: 15000 })
        await row.hover()
        const openButton = host.locator(
          `[data-testid="next-session-open-window"][data-session-id="${MANAGE_SESSION_ID}"]`
        )
        await expect(openButton).toBeVisible({ timeout: 15000 })
        const openingWin = app!.waitForEvent('window')
        await openButton.click()
        const win = await openingWin
        attachWindowGuards(win)
        await monitorWindow(label, win)
        await expect(win.getByTestId('next-shell')).toBeVisible({ timeout: 30000 })
        await waitForConnection(win, 30000)
        return win
      }
      const renamedTitle = `Renamed session ${randomUUID().slice(0, 8)}`
      await expect(first.getByTestId('next-session')).toHaveCount(40, { timeout: 30000 })
      const initialOrder = await readIds(first)
      const nonPinnedOrder = initialOrder.filter((id) => id !== MANAGE_SESSION_ID)
      expect(initialOrder).toContain(MANAGE_SESSION_ID)
      expect(initialOrder[0]).not.toBe(MANAGE_SESSION_ID)
      await expect(sessionRow(first)).toContainText(MANAGE_SESSION_TITLE)
      await expect(sessionRow(first)).toHaveAttribute('data-pinned', 'false')
      await expect(sessionRow(first)).toHaveAttribute('data-unread', /^(true|false)$/)
      await sessionRow(first).click()
      await expect(
        first.getByRole('heading', { level: 1, name: MANAGE_SESSION_TITLE })
      ).toBeVisible({ timeout: 15000 })

      const second = await openSessionWindow(first, 'win-1')
      await expect(
        second.getByRole('heading', { level: 1, name: MANAGE_SESSION_TITLE })
      ).toBeVisible({ timeout: 15000 })
      await expect(sessionRow(second)).toHaveAttribute('data-pinned', 'false')
      await expectBadge(app!, ACTIVE_SESSION_COUNT, 2)

      // Paging, search, and archive filter must not drift the deduplicated badge.
      const badgeBeforeFilters = await readBadgeSpy(app!)
      await first.getByTestId('next-list-next').click()
      await expect(first.getByTestId('next-session')).toHaveCount(20, { timeout: 15000 })
      await first.getByTestId('next-list-prev').click()
      await expect(first.getByTestId('next-session')).toHaveCount(40, { timeout: 15000 })
      const search = first.getByTestId('next-search')
      await search.fill(SEARCH_SESSION_TITLE)
      await expect(
        first.getByTestId('next-session').filter({ hasText: SEARCH_SESSION_TITLE })
      ).toBeVisible({ timeout: 15000 })
      await search.fill('')
      await expect(first.getByTestId('next-session')).toHaveCount(40, { timeout: 15000 })
      await first.getByTestId('next-archived').click()
      await expect(
        first.getByTestId('next-session').filter({ hasText: ARCHIVED_SESSION_TITLE })
      ).toBeVisible({ timeout: 15000 })
      await first.getByTestId('next-archived').click()
      await expect(first.getByTestId('next-session')).toHaveCount(40, { timeout: 15000 })
      const afterFilters = await readBadgeSpy(app!)
      expect(
        afterFilters.ipc
          .slice(badgeBeforeFilters.ipc.length)
          .every(
            (entry) =>
              entry.windowId !== null &&
              entry.badge.unread === ACTIVE_SESSION_COUNT &&
              entry.badge.waiting === 0
          )
      ).toBe(true)
      if (process.platform !== 'win32') {
        expect(
          afterFilters.os
            .slice(badgeBeforeFilters.os.length)
            .every((n) => n === ACTIVE_SESSION_COUNT)
        ).toBe(true)
        expect(afterFilters.os.every((n) => n <= ACTIVE_SESSION_COUNT)).toBe(true)
      }

      // Pin in window 1: pinned row moves first while non-pinned relative order stays intact.
      await sessionActions(first).click()
      await first.getByTestId('next-session-pin').click()
      const pinnedOrder = [MANAGE_SESSION_ID, ...nonPinnedOrder]
      for (const page of [first, second]) {
        await expect(sessionRow(page)).toHaveAttribute('data-pinned', 'true', { timeout: 15000 })
        await expect.poll(() => readIds(page), { timeout: 15000 }).toEqual(pinnedOrder)
      }

      // Rename in window 1 and verify both windows update without duplicating list rows.
      await sessionActions(first).click()
      await first.getByTestId('next-session-rename').click()
      await first.getByTestId('next-session-rename-input').fill(renamedTitle)
      await first.getByTestId('next-session-rename-save').click()
      for (const page of [first, second]) {
        await expect(page.getByRole('heading', { level: 1, name: renamedTitle })).toBeVisible({
          timeout: 15000
        })
        await expect(sessionRow(page)).toContainText(renamedTitle, { timeout: 15000 })
        await expect(sessionRow(page)).toHaveAttribute('data-pinned', 'true')
        await expect(page.getByTestId('next-session')).toHaveCount(40)
      }

      // Archive in window 1 and verify it moves from active to archived in both windows.
      await sessionActions(first).click()
      await first.getByTestId('next-session-archive').click()
      for (const page of [first, second]) {
        await expect(sessionRow(page)).toHaveCount(0, { timeout: 15000 })
        await page.getByTestId('next-archived').click()
        await expect(sessionRow(page)).toContainText(renamedTitle, { timeout: 15000 })
        await page.getByTestId('next-archived').click()
        await expect(sessionRow(page)).toHaveCount(0, { timeout: 15000 })
      }
      await expectBadge(app!, ACTIVE_SESSION_COUNT - 1, 2)
      const archivedBadge = await readBadgeSpy(app!)
      expect(
        archivedBadge.ipc.every(
          (entry) =>
            entry.windowId !== null &&
            entry.badge.waiting === 0 &&
            entry.badge.unread <= ACTIVE_SESSION_COUNT
        )
      ).toBe(true)
      if (process.platform !== 'win32') {
        expect(archivedBadge.os.every((n) => n <= ACTIVE_SESSION_COUNT)).toBe(true)
      }
      await sampleMemory('manage-archived', [
        ['win-0', first],
        ['win-1', second]
      ])

      // Restart against the same dataDir/profileDir and verify rename + pin + archive persisted.
      watched.length = 0
      await sampling
      for (const cdp of cdpSessions.values()) {
        await cdp.detach().catch(() => {})
      }
      cdpSessions.clear()
      await closeDesktopApp(app)
      app = undefined

      app = await launchDesktopApp()
      const restarted = await app.firstWindow()
      attachWindowGuards(restarted)
      await monitorWindow('win-0-restarted', restarted)
      await expect(restarted.getByTestId('next-shell')).toBeVisible({ timeout: 30000 })
      await waitForConnection(restarted, 30000)
      await expect(restarted.getByTestId('next-session')).toHaveCount(40, { timeout: 30000 })
      await expect(sessionRow(restarted)).toHaveCount(0)
      await expectBadge(app!, ACTIVE_SESSION_COUNT - 1, 1)

      await restarted.getByTestId('next-archived').click()
      await expect(sessionRow(restarted)).toContainText(renamedTitle, { timeout: 15000 })
      await expect(sessionRow(restarted)).toHaveAttribute('data-pinned', 'true')

      // Restore after restart and confirm both windows see it pinned first, then unpin.
      await sessionActions(restarted).click()
      await restarted.getByTestId('next-session-restore').click()
      await expect(sessionRow(restarted)).toHaveCount(0, { timeout: 15000 })
      await restarted.getByTestId('next-archived').click()
      await expect(sessionRow(restarted)).toContainText(renamedTitle, { timeout: 15000 })
      await expect(sessionRow(restarted)).toHaveAttribute('data-pinned', 'true')
      await expect(restarted.getByTestId('next-session')).toHaveCount(40)
      await expect.poll(() => readIds(restarted), { timeout: 15000 }).toEqual(pinnedOrder)

      const restartedSecond = await openSessionWindow(restarted, 'win-1-restarted')
      await expect(
        restartedSecond.getByRole('heading', { level: 1, name: renamedTitle })
      ).toBeVisible({ timeout: 15000 })
      await expect(sessionRow(restartedSecond)).toContainText(renamedTitle, { timeout: 15000 })
      await expect(sessionRow(restartedSecond)).toHaveAttribute('data-pinned', 'true')
      await expect.poll(() => readIds(restartedSecond), { timeout: 15000 }).toEqual(pinnedOrder)

      await sessionActions(restarted).click()
      await restarted.getByTestId('next-session-unpin').click()
      for (const page of [restarted, restartedSecond]) {
        await expect(sessionRow(page)).toHaveAttribute('data-pinned', 'false', { timeout: 15000 })
        await expect
          .poll(async () => (await readIds(page)).filter((id) => id !== MANAGE_SESSION_ID), {
            timeout: 15000
          })
          .toEqual(nonPinnedOrder)
      }
      await expectBadge(app!, ACTIVE_SESSION_COUNT, 2)
      await sessionActions(restarted).click()
      await restarted.getByTestId('next-session-mark-read').click()
      for (const page of [restarted, restartedSecond]) {
        await expect(sessionRow(page)).toHaveAttribute('data-unread', 'false', { timeout: 15000 })
      }
      await expectBadge(app!, ACTIVE_SESSION_COUNT - 1, 2)
      await sessionActions(restarted).click()
      await restarted.getByTestId('next-session-mark-unread').click()
      for (const page of [restarted, restartedSecond]) {
        await expect(sessionRow(page)).toHaveAttribute('data-unread', 'true', { timeout: 15000 })
      }
      await expectBadge(app!, ACTIVE_SESSION_COUNT, 2)
      await sessionActions(restarted).click()
      await restarted.getByTestId('next-session-mark-read').click()
      for (const page of [restarted, restartedSecond]) {
        await expect(sessionRow(page)).toHaveAttribute('data-unread', 'false', { timeout: 15000 })
      }
      await expectBadge(app!, ACTIVE_SESSION_COUNT - 1, 2)
      const unreadOnly = restartedSecond.getByTestId('next-unread-only')
      await expect(unreadOnly).not.toBeChecked()
      await unreadOnly.check()
      await expect(unreadOnly).toBeChecked()
      await expect(sessionRow(restartedSecond)).toHaveCount(0, { timeout: 15000 })
      await expect(restartedSecond.getByTestId('next-session')).toHaveCount(40, { timeout: 15000 })
      await expect
        .poll(
          () =>
            restartedSecond
              .getByTestId('next-session')
              .evaluateAll(
                (nodes) =>
                  nodes.length > 0 && nodes.every((n) => n.getAttribute('data-unread') === 'true')
              ),
          { timeout: 15000 }
        )
        .toBe(true)
      await expect(
        restartedSecond.getByRole('heading', { level: 1, name: renamedTitle })
      ).toBeVisible({ timeout: 15000 })
      await expect(restartedSecond.getByTestId('next-history')).toBeVisible({ timeout: 15000 })
      await expect(restartedSecond.getByTestId('next-input')).toBeEditable({ timeout: 15000 })
      await sessionActions(restarted).click()
      await restarted.getByTestId('next-session-mark-unread').click()
      await expect(sessionRow(restarted)).toHaveAttribute('data-unread', 'true', { timeout: 15000 })
      await expect(sessionRow(restartedSecond)).toHaveAttribute('data-unread', 'true', {
        timeout: 15000
      })
      await expectBadge(app!, ACTIVE_SESSION_COUNT, 2)
      await sessionActions(restarted).click()
      await restarted.getByTestId('next-session-mark-read').click()
      await expect(sessionRow(restartedSecond)).toHaveCount(0, { timeout: 15000 })
      await expect(
        restartedSecond.getByRole('heading', { level: 1, name: renamedTitle })
      ).toBeVisible({ timeout: 15000 })
      await expect(restartedSecond.getByTestId('next-history')).toBeVisible({ timeout: 15000 })
      await expect(restartedSecond.getByTestId('next-input')).toBeEditable({ timeout: 15000 })
      await expectBadge(app!, ACTIVE_SESSION_COUNT - 1, 2)
      await unreadOnly.uncheck()
      await expect(unreadOnly).not.toBeChecked()
      await expect(sessionRow(restartedSecond)).toHaveAttribute('data-unread', 'false', {
        timeout: 15000
      })
      await expect
        .poll(
          async () => (await readIds(restartedSecond)).filter((id) => id !== MANAGE_SESSION_ID),
          { timeout: 15000 }
        )
        .toEqual(nonPinnedOrder)
      await sampleMemory('manage-unarchived', [
        ['win-0-restarted', restarted],
        ['win-1-restarted', restartedSecond]
      ])
      // Drain the last sample before the intentional close destroys its CDP session.
      const monitored = watched.findIndex(([, page]) => page === restartedSecond)
      expect(monitored).toBeGreaterThanOrEqual(0)
      watched.splice(monitored, 1)
      await sampling
      await restartedSecond.close()
      await expectBadge(app!, ACTIVE_SESSION_COUNT - 1, 1, 5000)
      const finalBadge = await readBadgeSpy(app!)
      expect(
        finalBadge.ipc.every(
          (entry) =>
            entry.windowId !== null &&
            entry.badge.waiting === 0 &&
            entry.badge.unread <= ACTIVE_SESSION_COUNT
        )
      ).toBe(true)
      if (process.platform !== 'win32') {
        expect(finalBadge.os.every((n) => n <= ACTIVE_SESSION_COUNT)).toBe(true)
      }
      await restarted.screenshot({ path: test.info().outputPath('managed.png') })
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
          line.includes('Desktop Roost bounded index step') ||
          line.includes('Roost full room projection') ||
          line.includes('Next history repairing damaged derived index') ||
          line.includes('Next history index corrupt on tail seek') ||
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
      // Preserve the separate cold-open trace. A single gesture can continue
      // from durably committed progress but must never invoke full repair.
      const seekStart = (await trace()).length
      await sampleMemory('large-before-older', [['win-0', first]])
      await first.getByTestId('next-older').click()
      await expect
        .poll(async () => (await readVisibleHistory(first)).texts.map(parseHistoryIndex), {
          timeout: 60_000
        })
        .toEqual(Array.from({ length: 48 }, (_, i) => 9952 + i))
      expect(new Set((await readVisibleHistory(first)).ids).size).toBe(48)
      let olderLines: string[] = []
      await expect
        .poll(async () => {
          olderLines = (await trace()).slice(seekStart)
          return parseTraceFields(olderLines, 'Next history seek').some((f) => f.tail === false)
        })
        .toBe(true)
      expect(
        olderLines.filter(
          (line) =>
            line.includes('Desktop Roost index catch-up') ||
            line.includes('Roost full room projection') ||
            line.includes('Next history repairing damaged derived index') ||
            line.includes('Next history index corrupt on tail seek')
        )
      ).toEqual([])
      const olderSeeks = parseTraceFields(olderLines, 'Next history seek').filter(
        (f) => f.tail === false
      )
      expect(olderSeeks.length).toBeGreaterThanOrEqual(1)
      for (const seek of olderSeeks) {
        expect(seek.limit).toBe(24)
        expectInt(seek.scanned, 'scanned', 0, 48)
      }
      const steps = parseTraceFields(olderLines, 'Desktop Roost bounded index step')
      expect(steps.length).toBeGreaterThan(1)
      expect(steps.length).toBeLessThanOrEqual(64)
      for (const step of steps) {
        expectInt(step.max_events, 'max_events', 1, 512)
        expectInt(step.target, 'target', 1)
      }
      await sampleMemory('large-after-older', [['win-0', first]])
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
    await verifyNextProjectFilter(first, readSeedField(seedResult.stdout, 'projectId'))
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

    await checkNextSettings(first, second)
    await checkNextWorkspaceTools(first)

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

    // Direct seek uses the same history view. Move both ways from an interior
    // message, including the boundary immediately before the located page.
    const messages = first.getByTestId('next-message')
    await first.getByTestId('next-jump-toggle').click()
    const jump = first.getByTestId('next-jump-input')
    await jump.fill('msg-missing')
    await first.getByTestId('next-jump-submit').click()
    await expect(first.getByTestId('next-jump-error')).toBeVisible()
    await expect(messages.last()).toContainText(NEWEST_MARKER)
    await jump.fill('msg-0500')
    await first.getByTestId('next-jump-submit').click()
    await expect(messages.last()).toContainText('history-0500')
    await expect(messages.first()).toContainText('history-0477')
    await first.getByTestId('next-older').click()
    await expect(messages.first()).toContainText('history-0453')
    await first.getByTestId('next-newer').click()
    await expect(messages.last()).toContainText('history-0524')
    await expect(second.getByTestId('next-message').last()).toContainText(NEWEST_MARKER)
    await first.getByTestId('next-latest').click()
    await expect(messages.last()).toContainText(NEWEST_MARKER)
    await expect(first.getByTestId('next-input')).toHaveValue('draft-0')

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

    await writeAtomic(join(holdBarrier, 'release'), releaseToken)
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
      await page.getByTestId('next-connection').evaluate((el, manual) => {
        const observer = new MutationObserver(() => {
          if (el.getAttribute('data-state') === 'disconnected') {
            el.setAttribute('data-saw-disconnect', 'yes')
            observer.disconnect()
            // Reconnect one window manually while the other uses backoff.
            if (manual) {
              const button = el.querySelector<HTMLButtonElement>('[data-testid="next-reconnect"]')
              if (!button) throw new Error('Missing reconnect button')
              button.click()
            }
          }
        })
        observer.observe(el, { attributes: true, attributeFilter: ['data-state'] })
      }, page === first)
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

    await expect(second.getByTestId('next-input')).toHaveValue('draft-1')
    await expect(first.getByTestId('next-receipt')).toHaveAttribute('data-state', 'unknown')
    await first.getByTestId('next-check-receipt').click()
    await expect(first.getByTestId('next-receipt')).toHaveAttribute('data-state', 'confirmed')
    await expect(first.getByTestId('next-input')).toHaveValue('')
    const executions = (await readAcpEvents(tmpRoot)).filter(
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
      (await readAcpEvents(tmpRoot)).filter(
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
    const eventsBeforeStop = (await readAcpEvents(tmpRoot)).length
    await expect(first.getByTestId('next-stop')).toBeEnabled({ timeout: 15000 })
    await first.getByTestId('next-stop').click()
    await expect(first.getByTestId('next-stop')).toHaveCount(0, { timeout: 25000 })
    await expect
      .poll(
        async () => {
          const afterStop = (await readAcpEvents(tmpRoot)).slice(eventsBeforeStop)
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
    const stopEvents = await readAcpEvents(tmpRoot)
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
          const events = await readAcpEvents(tmpRoot)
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
    await verifyAgentSettings(first, second)
    await verifyRealRevocationAndManualReconnect(first, second, dataDir, workspaceId)
    await verifyNextSearchArrowDown(first)
    await verifyNextSessionTarget(first, app, workspaceId)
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
