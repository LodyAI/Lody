import { channel } from 'node:diagnostics_channel'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import {
  test,
  expect,
  _electron,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import { getCaseRng, resolveLocalCliHostEnv, selectProject } from './lib/host-endpoint.mts'
import { archiveDesktopFailureBundle, closeDesktopApp } from './lib/cloud-fixture.mts'
import { caseSlug } from './lib/rng.mts'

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
const VISIBLE_COMPOSER_SELECTOR = '#chat-prompt:visible, [data-keyboard-nav="composer"]:visible'
const RUST_LOG_FILTER =
  'warn,lody_diagnostics::pipeline=debug,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_runtime::loro_session_runner=debug,lody_runtime::loro_session_lifecycle=debug,lody_engine::session_loro::queue=debug,lody_engine::session_loro::input_queue=debug'

const ROUNDS_PER_FORMAT = Math.max(1, Number(process.env.LODY_QUEUE_DRAIN_ROUNDS || '10'))
const PAUSED_CHECK_ROUNDS_PER_FORMAT = 2
const QUEUE_ROW_CLEAR_TIMEOUT_MS = 10_000

test.setTimeout(600000)

type SessionFormat = 'roost' | 'loro'
type MsgState =
  | 'executed'
  | 'queued-paused-visible'
  | 'queued-visible'
  | 'queued-pending-visible'
  | 'duplicate-rows'
  | 'still-queued-after-exec'
  | 'duplicate-exec'
  | 'lost'

interface QueueRowMatch {
  source: 'queue-row' | 'pending-queue-row'
  id: string
  inputId: string
  paused: boolean
  rowState: string
  text: string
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

interface DrainRoundResult {
  format: SessionFormat
  pattern:
    | 'stop_then_queue_drain'
    | 'queue_two_stop_resume'
    | 'queue_two_stop_racing_submit'
    | 'soak_exact_400ms_race'
  round: number
  sessionId: string
  stopApplied?: boolean
  leftoverRows?: QueueRowMatch[]
  messages: Record<
    string,
    {
      marker: string
      state: MsgState
      acpStarts: number
      queueRowClearMs?: number | null
      rows?: QueueRowMatch[]
      detail?: string
    }
  >
}

async function countCompletedInputSubmits(dataDir: string): Promise<number> {
  const logsDir = join(dataDir, 'logs')
  if (!existsSync(logsDir)) return 0
  let count = 0
  for (const name of readdirSync(logsDir)) {
    if (!name.startsWith('daemon-') || !name.endsWith('.jsonl')) continue
    const raw = await readFile(join(logsDir, name), 'utf8').catch(() => '')
    for (const line of raw.split('\n')) {
      if (!line.includes('"input/submit"') || !line.includes('completed')) continue
      try {
        const entry = JSON.parse(line) as { method?: string; message?: string }
        if (
          entry.method === 'input/submit' &&
          (entry.message === 'rpc completed' || entry.message === 'slow rpc completed')
        ) {
          count += 1
        }
      } catch {
        // Ignore partial trailing line while daemon is flushing.
      }
    }
  }
  return count
}

async function cleanupPausedQueueRows(page: Page): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    const removeBtn = page.getByRole('button', { name: /remove|delete/i }).first()
    if (await removeBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      await removeBtn.click().catch(() => undefined)
      continue
    }
    const moreBtn = page
      .locator('[data-queue-paused-tag]')
      .first()
      .locator(
        'xpath=ancestor::*[.//button[@aria-haspopup="menu"]][1]//button[@aria-haspopup="menu"]'
      )
      .first()
    if (await moreBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
      await moreBtn.click().catch(() => undefined)
      await page
        .getByRole('menuitem', { name: /remove|delete/i })
        .first()
        .click()
        .catch(() => undefined)
      continue
    }
    break
  }
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
  const tmp = `${filePath}.${getCaseRng(test.info()).uuid()}.tmp`
  await writeFile(tmp, content, 'utf8')
  const { rename } = await import('node:fs/promises')
  await rename(tmp, filePath)
}

async function readAcpEvents(eventLogPath: string): Promise<AcpEvent[]> {
  if (!existsSync(eventLogPath)) return []
  const raw = await readFile(eventLogPath, 'utf8').catch(() => '')
  return raw
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as AcpEvent]
      } catch {
        return []
      }
    })
}

function countMarkerStarts(events: AcpEvent[], marker: string): number {
  return events.filter(
    (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === marker
  ).length
}

/**
 * Waits for every marker to reach ACP `prompt-start` (up to `startTimeoutMs`),
 * then polls up to `QUEUE_ROW_CLEAR_TIMEOUT_MS` per marker (measured from that
 * marker's first observed `prompt-start`) for its queue row to disappear.
 * Returns `queueRowClearMs` per marker (`null` if still queued after timeout).
 */
async function waitForStartsAndQueueClear(
  page: Page,
  eventLogPath: string,
  markers: string[],
  startTimeoutMs = 25_000,
  clearTimeoutMs = QUEUE_ROW_CLEAR_TIMEOUT_MS
): Promise<Record<string, number | null>> {
  const loopStartedAt = Date.now()
  const startedAtMs: Record<string, number> = {}
  const clearMs: Record<string, number | null> = Object.fromEntries(markers.map((m) => [m, null]))
  const settled = new Set<string>()

  while (settled.size < markers.length) {
    const now = Date.now()
    const evs = await readAcpEvents(eventLogPath)
    const allRows = await readQueueRows(page)

    for (const marker of markers) {
      if (settled.has(marker)) continue
      if (startedAtMs[marker] === undefined && countMarkerStarts(evs, marker) >= 1) {
        startedAtMs[marker] = now
      }
      const started = startedAtMs[marker]
      if (started === undefined) {
        if (now - loopStartedAt >= startTimeoutMs) {
          settled.add(marker)
        }
        continue
      }
      const hasRow = allRows.some((row) => row.text.includes(`[MARK:${marker}]`))
      if (!hasRow) {
        clearMs[marker] = now - started
        settled.add(marker)
      } else if (now - started >= clearTimeoutMs) {
        clearMs[marker] = null
        settled.add(marker)
      }
    }

    if (settled.size < markers.length) {
      await page.waitForTimeout(100)
    }
  }
  return clearMs
}

async function readQueuePanelInfo(page: Page): Promise<{
  visible: boolean
  text: string
  pausedTagCount: number
}> {
  return page.evaluate(() => {
    const region = document.querySelector<HTMLElement>(
      '[data-message-queue], [data-testid="message-queue"]'
    )
    const pausedTagCount = document.querySelectorAll('[data-queue-paused-tag]').length
    if (region) {
      return {
        visible: true,
        text: region.innerText.replace(/\s+/g, ' ').trim(),
        pausedTagCount
      }
    }
    // Fallback: look for collapsible trigger containing "Up next" / "Paused drafts"
    const triggers = [...document.querySelectorAll<HTMLElement>('button')]
    const qBtn = triggers.find((b) =>
      /up next|paused drafts|\d+\s+queued|\d+\s+paused/i.test(b.innerText || '')
    )
    if (qBtn) {
      const container = qBtn.closest('section, aside, div')?.parentElement ?? qBtn
      return {
        visible: true,
        text: container.innerText.replace(/\s+/g, ' ').trim().slice(0, 600),
        pausedTagCount
      }
    }
    return { visible: false, text: '', pausedTagCount }
  })
}

async function readQueueRows(page: Page): Promise<QueueRowMatch[]> {
  return page.evaluate(() => {
    const out: Array<{
      source: 'queue-row' | 'pending-queue-row'
      id: string
      inputId: string
      paused: boolean
      rowState: string
      text: string
    }> = []
    for (const el of document.querySelectorAll<HTMLElement>('[data-queue-row]')) {
      out.push({
        source: 'queue-row',
        id: el.getAttribute('data-queue-row-id') ?? 'unknown',
        inputId: el.getAttribute('data-queue-input-id') ?? 'unknown',
        paused: el.querySelector('[data-queue-paused-tag]') !== null,
        rowState: el.getAttribute('data-queue-row-state') ?? 'unknown',
        text: el.innerText.replace(/\s+/g, ' ').trim().slice(0, 240)
      })
    }
    for (const el of document.querySelectorAll<HTMLElement>('[data-pending-queue-row]')) {
      out.push({
        source: 'pending-queue-row',
        id: el.getAttribute('data-pending-queue-row') ?? 'unknown',
        inputId: el.getAttribute('data-pending-queue-row') ?? 'unknown',
        paused: el.querySelector('[data-queue-paused-tag]') !== null,
        rowState: el.getAttribute('data-pending-queue-state') ?? 'unknown',
        text: el.innerText.replace(/\s+/g, ' ').trim().slice(0, 240)
      })
    }
    return out
  })
}

async function classifyMessage(
  page: Page,
  eventLogPath: string,
  marker: string
): Promise<{ state: MsgState; acpStarts: number; rows: QueueRowMatch[]; detail?: string }> {
  const evs = await readAcpEvents(eventLogPath)
  const starts = countMarkerStarts(evs, marker)
  const rows = (await readQueueRows(page)).filter((row) => row.text.includes(`[MARK:${marker}]`))
  const detail = rows.length > 0 ? JSON.stringify(rows) : undefined

  if (starts > 1) {
    return { state: 'duplicate-exec', acpStarts: starts, rows, detail }
  }
  if (starts === 1) {
    if (rows.length > 0) {
      return { state: 'still-queued-after-exec', acpStarts: starts, rows, detail }
    }
    return { state: 'executed', acpStarts: starts, rows }
  }
  if (rows.length === 0) {
    const q = await readQueuePanelInfo(page)
    return { state: 'lost', acpStarts: 0, rows, detail: q.text.slice(0, 200) }
  }
  if (rows.length > 1) {
    return { state: 'duplicate-rows', acpStarts: 0, rows, detail }
  }
  const only = rows[0]!
  if (only.source === 'pending-queue-row') {
    return { state: 'queued-pending-visible', acpStarts: 0, rows, detail }
  }
  if (only.paused) {
    return { state: 'queued-paused-visible', acpStarts: 0, rows, detail }
  }
  return { state: 'queued-visible', acpStarts: 0, rows, detail }
}

async function createHarness() {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox } = await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: false,
    seedE2ee: false
  })
  const {
    convexUrl: url,
    workspaceId,
    workspaceSlug,
    testAccount: { email, password }
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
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
    if (request.socket.localPort !== Number(new URL(url).port)) return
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

  let app: ElectronApplication | undefined
  let page: Page | undefined
  const pageErrors: string[] = []
  const reactErrors: string[] = []

  const h = {
    server,
    tmpRoot,
    dataDir,
    workspaceId,
    workspaceSlug,
    pageErrors,
    reactErrors,
    get page() {
      return page!
    },
    async launch() {
      const env = box.env({
        HOME: homeDir,
        XDG_STATE_HOME: xdgStateDir,
        LODY_PLATFORM: 'cloud',
        LODY_DESKTOP_APP_SERVER: '1',
        LODY_CLI_RUNTIME: 'rust-strict',
        LODY_E2E: '1',
        ...(process.env.LODY_E2E_SHOW_WINDOW === '1' ? { LODY_E2E_SHOW_WINDOW: '1' } : {}),
        ...resolveLocalCliHostEnv(),
        LODY_E2E_SELFHOST_URL: url,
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
      const electronCtx = app.context()
      electronCtx.on('weberror', (err) => {
        pageErrors.push(err.error().message)
      })
      electronCtx.on('console', (msg) => {
        const text = msg.text()
        if (
          msg.type() === 'error' &&
          /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
        ) {
          reactErrors.push(text)
        }
        void appendFile(consoleLogPath, `[queue-drain][${msg.type()}] ${text}\n`)
      })

      page = await app.firstWindow({ timeout: 60000 })
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
      await expect
        .poll(() => h.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
        .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
      return page
    },
    async invoke<T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T> {
      await page!.waitForFunction(() => !!Reflect.get(window, 'ipc'))
      return page!.evaluate(
        ({ ipcChannel, args }) =>
          (
            window as unknown as {
              ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
            }
          ).ipc.invoke(ipcChannel, ...args),
        { ipcChannel, args }
      ) as Promise<T>
    },
    async bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
      return page!.evaluate(
        ({ method, args }) =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
            }
          ).__LODY_E2E_BRIDGE__[method](...args),
        { method, args }
      ) as Promise<T>
    },
    async signInAndSetup() {
      const p = await h.launch()
      await h.invoke('auth.signInWithDevEmailPassword', {
        email,
        password,
        rememberMe: true
      })
      await h.invoke('auth.setActive', { organizationId: workspaceId })
      await p.evaluate(() => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', 'true')
        localStorage.setItem('lody-queued-message-behavior', JSON.stringify('queue'))
      })
      await p.reload()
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
      await h.bridge('navigate', `/${workspaceSlug}/chat`)
      await expect
        .poll(() => h.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId, runtimeReady: true })
      await expect.poll(() => h.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
      const project = await h.bridge<{ name: string }>('addLocalProject', server.projectDir)
      await h.bridge('seedCustomAgent', {
        name: 'Desktop Scripted ACP',
        command: scriptedAcpBin,
        args: ['--behave', 'next-options', '--event-log', server.acpEventLogPath]
      })
      return { page: p, projectName: project.name }
    },
    async setRoostEnabled(enabled: boolean) {
      await page!.evaluate((val) => {
        localStorage.setItem('lody-roost-history-enabled', val ? 'true' : 'false')
        localStorage.setItem('lody-queued-message-behavior', JSON.stringify('queue'))
      }, enabled)
      await page!.reload()
      await page!.waitForFunction(
        () =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
            }
          ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
        undefined,
        { timeout: 45000 }
      )
      await h.bridge('navigate', `/${workspaceSlug}/chat`)
      await expect
        .poll(() => h.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId, runtimeReady: true })
      await expect.poll(() => h.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
    },
    async createSession(format: SessionFormat, projectName: string): Promise<string> {
      const p = page!
      await h.bridge('navigate', `/${workspaceSlug}/chat`)
      await selectProject(p, projectName)
      const initMarker = `init-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await p.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${initMarker}]`)
      await expect(p.getByTestId('composer-send').first()).toBeEnabled({ timeout: 20000 })
      await p.getByTestId('composer-send').first().click()
      await expect(p).toHaveURL(new RegExp(`#/[^/]+/sessions/([^/?]+)`), { timeout: 30000 })
      const match = /#\/[^/]+\/sessions\/([^/?]+)/.exec(p.url())
      expect(match?.[1]).toBeTruthy()
      const sid = match![1]!
      const viewport = p.locator('[data-conversation-scroll-engine]').first()
      await expect(
        viewport.getByText(`Echo: [MARK:${initMarker}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 30000 })
      await expect(p.getByTestId('composer-stop').first()).toBeHidden({ timeout: 20000 })
      return sid
    },
    async navigateToSession(sid: string) {
      const p = page!
      await h.bridge('navigate', `/${workspaceSlug}/sessions/${sid}`)
      await expect(p).toHaveURL(new RegExp(`#/[^/]+/sessions/${sid}(?:\\?.*)?$`, 'u'), {
        timeout: 30000
      })
      const streamLocator = p.locator(`[data-window-session-stream-ready="${sid}"]`)
      if (!(await streamLocator.isVisible().catch(() => false))) {
        const firstTab = p.locator('[role="tab"]').first()
        if (await firstTab.isVisible().catch(() => false)) {
          await firstTab.click()
        }
      }
      await expect(streamLocator).toBeVisible({ timeout: 30000 })
      await expect(p.locator(VISIBLE_COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
    },
    async saveArtifacts(
      prefix: string,
      opts?: { error?: unknown; progress?: Record<string, unknown> }
    ) {
      let lastQueueRows: QueueRowMatch[] = []
      if (page) {
        lastQueueRows = await Promise.race([
          readQueueRows(page).catch(() => []),
          new Promise<QueueRowMatch[]>((r) => setTimeout(() => r([]), 2000))
        ])
      }
      const lastAcpEvents = (await readAcpEvents(server.acpEventLogPath).catch(() => [])).slice(-30)
      await archiveDesktopFailureBundle({
        testInfo: test.info(),
        specFile: 'main-desktop-cloud-queue-drain.spec.ts',
        prefix,
        error: opts?.error,
        app,
        dataDir,
        profileDir,
        consoleLogPath,
        acpEventLogPath: server.acpEventLogPath,
        pageErrors,
        reactErrors,
        electronDir,
        repoRoot,
        appServerBin,
        rustCliBin,
        scriptedAcpBin,
        ports: { convex: Number(new URL(url).port) || 0 },
        timeoutMs: 12_000,
        extraPageState: {
          progress: opts?.progress ?? null,
          lastQueueRows,
          lastAcpEvents
        }
      })
    },
    async dispose(failed: boolean, saveIfAborted?: () => Promise<void>) {
      requests.unsubscribe(observe)
      const timedOutOrFailed =
        failed ||
        (test.info().status !== undefined && test.info().status !== test.info().expectedStatus)
      if (timedOutOrFailed && saveIfAborted) {
        await saveIfAborted().catch(() => undefined)
      }
      if (app) {
        await closeDesktopApp(app).catch(() => undefined)
      }
      await box.close().catch(() => undefined)
      if (!timedOutOrFailed && process.env.LODY_E2E_KEEP_TMP !== '1') {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      } else if (timedOutOrFailed) {
        console.log('[queue-drain] preserved temp root:', tmpRoot)
      }
    }
  }
  return h
}

async function runQueueDrainForFormat(format: SessionFormat): Promise<void> {
  const h = await createHarness()
  let failed = false
  let artifactsSaved = false
  const results: DrainRoundResult[] = []
  const repeatLabel = process.env.LODY_ACCEPTANCE_REPEAT_INDEX?.trim() || '1'
  const artifactBase = process.env.LODY_ACCEPTANCE_ROUND_DIR?.trim() || test.info().outputDir
  const progressDir = join(artifactBase, `${caseSlug(test.info().title)}-r${repeatLabel}`)
  const progress: {
    format: SessionFormat
    startedAt: string
    currentPattern: string
    currentRound: number
    currentSessionId: string | null
    roundStartedAtMs: number | null
    completedRounds: Array<{
      pattern: string
      round: number
      sessionId: string
      durationMs: number
    }>
  } = {
    format,
    startedAt: new Date().toISOString(),
    currentPattern: 'init',
    currentRound: 0,
    currentSessionId: null,
    roundStartedAtMs: null,
    completedRounds: []
  }
  const flushProgress = () => {
    try {
      mkdirSync(progressDir, { recursive: true })
      writeFileSync(
        join(progressDir, 'queue-drain-progress.json'),
        `${JSON.stringify(progress, null, 2)}\n`,
        'utf8'
      )
    } catch {
      // Best-effort snapshot so even a hard Playwright timeout preserves progress.
    }
  }
  const markRoundStart = (pattern: string, round: number, sessionId: string) => {
    progress.currentPattern = pattern
    progress.currentRound = round
    progress.currentSessionId = sessionId
    progress.roundStartedAtMs = Date.now()
    flushProgress()
  }
  const markRoundEnd = (pattern: string, round: number, sessionId: string) => {
    if (progress.roundStartedAtMs !== null) {
      progress.completedRounds.push({
        pattern,
        round,
        sessionId,
        durationMs: Date.now() - progress.roundStartedAtMs
      })
      progress.roundStartedAtMs = null
      flushProgress()
    }
  }
  const saveOnce = async (prefix: string, error?: unknown) => {
    if (artifactsSaved) return
    artifactsSaved = true
    flushProgress()
    await h.saveArtifacts(prefix, { error, progress })
  }

  try {
    const { projectName } = await h.signInAndSetup()
    const p = h.page
    const composer = p.locator(VISIBLE_COMPOSER_SELECTOR).first()
    const sendBtn = p.getByTestId('composer-send').first()
    const stopBtn = p.getByTestId('composer-stop').first()
    const viewport = p.locator('[data-conversation-scroll-engine]').first()

    await h.setRoostEnabled(format === 'roost')
    const sids = [
      await h.createSession(format, projectName),
      await h.createSession(format, projectName)
    ]

    // Pattern A: Exact soak Op 3 (stop_stream) -> Op 4 (queue_drain) on same session.
    for (let round = 1; round <= ROUNDS_PER_FORMAT; round += 1) {
      const sid = sids[round % sids.length]!
      const stopTok = `qd-stop-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const q1Tok = `qd-q1-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const q2Tok = `qd-q2-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const q3Tok = `qd-q3-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const stopHold = join(h.tmpRoot, `qd-stop-hold-${getCaseRng(test.info()).uuid()}`)
      const q1Hold = join(h.tmpRoot, `qd-q1-hold-${getCaseRng(test.info()).uuid()}`)
      const rel = `qdrel-${getCaseRng(test.info()).uuid().slice(0, 6)}`

      await h.navigateToSession(sid)
      markRoundStart('stop_then_queue_drain', round, sid)

      // Step 1: Send held message & click Stop (empty queue).
      await composer.fill(`[MARK:${stopTok}] [SCRIPTED:HOLD:${stopHold}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect.poll(() => existsSync(join(stopHold, 'entered')), { timeout: 30000 }).toBe(true)
      await expect(stopBtn).toBeVisible({ timeout: 15000 })
      await stopBtn.click()
      await expect(stopBtn).toBeHidden({ timeout: 30000 })
      await writeAtomic(join(stopHold, 'release'), 'after-stop').catch(() => undefined)

      // Step 2: Send q1 (held) while idle, then queue q2 & q3 while q1 holds, then release q1.
      await composer.fill(`[MARK:${q1Tok}] [SCRIPTED:HOLD:${q1Hold}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect.poll(() => existsSync(join(q1Hold, 'entered')), { timeout: 30000 }).toBe(true)

      await composer.fill(`[MARK:${q2Tok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 15000 })
      await sendBtn.click()

      await composer.fill(`[MARK:${q3Tok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 15000 })
      await sendBtn.click()

      await pageWaitForQueueText(p, q2Tok, q3Tok)
      await writeAtomic(join(q1Hold, 'release'), rel)
      await expect(
        viewport.getByText(`Hold released: ${rel}`, { exact: false }).first()
      ).toBeVisible({
        timeout: 45000
      })

      // Wait for q2 and q3 to reach prompt-start and for their queue rows to clear (10s cap).
      const clearMs = await waitForStartsAndQueueClear(p, h.server.acpEventLogPath, [
        q1Tok,
        q2Tok,
        q3Tok
      ])
      await expect(stopBtn)
        .toBeHidden({ timeout: 20000 })
        .catch(() => undefined)

      results.push({
        format,
        pattern: 'stop_then_queue_drain',
        round,
        sessionId: sid,
        stopApplied: true,
        messages: {
          q1: {
            marker: q1Tok,
            queueRowClearMs: clearMs[q1Tok] ?? null,
            ...(await classifyMessage(p, h.server.acpEventLogPath, q1Tok))
          },
          q2: {
            marker: q2Tok,
            queueRowClearMs: clearMs[q2Tok] ?? null,
            ...(await classifyMessage(p, h.server.acpEventLogPath, q2Tok))
          },
          q3: {
            marker: q3Tok,
            queueRowClearMs: clearMs[q3Tok] ?? null,
            ...(await classifyMessage(p, h.server.acpEventLogPath, q3Tok))
          }
        }
      })
      markRoundEnd('stop_then_queue_drain', round, sid)
    }

    // Pattern B1: Queue 2 while running -> wait until both input/submit RPCs succeed -> Stop ->
    // verify Paused UI & no auto-drain -> manual resume of 1st (2nd stays paused).
    for (let round = 1; round <= PAUSED_CHECK_ROUNDS_PER_FORMAT; round += 1) {
      const sid = sids[0]!
      const p0Tok = `qp-p0-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const p1Tok = `qp-p1-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const p2Tok = `qp-p2-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const hold = join(h.tmpRoot, `qp-hold-${getCaseRng(test.info()).uuid()}`)

      await h.navigateToSession(sid)
      markRoundStart('queue_two_stop_resume', round, sid)
      await composer.fill(`[MARK:${p0Tok}] [SCRIPTED:HOLD:${hold}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect.poll(() => existsSync(join(hold, 'entered')), { timeout: 30000 }).toBe(true)

      const submitsBeforeQueue =
        format === 'roost' ? await countCompletedInputSubmits(h.dataDir) : 0

      await composer.fill(`[MARK:${p1Tok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 15000 })
      await sendBtn.click()

      await composer.fill(`[MARK:${p2Tok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 15000 })
      await sendBtn.click()

      // Only canonical roost sessions send queued prompts via input/submit; legacy loro
      // sessions queue via session doc mq items (promoting from pending-queue-row to queue-row).
      if (format === 'roost') {
        await expect
          .poll(() => countCompletedInputSubmits(h.dataDir), {
            timeout: 30000,
            intervals: [100, 250]
          })
          .toBeGreaterThanOrEqual(submitsBeforeQueue + 2)
      } else {
        await expect
          .poll(
            async () => {
              const rows = await readQueueRows(p)
              return [p1Tok, p2Tok].every((tok) =>
                rows.some((r) => r.source === 'queue-row' && r.text.includes(`[MARK:${tok}]`))
              )
            },
            { timeout: 30000, intervals: [100, 250] }
          )
          .toBe(true)
      }
      await pageWaitForQueueText(p, p1Tok, p2Tok)
      await expect(stopBtn).toBeVisible({ timeout: 15000 })
      await stopBtn.click()
      await expect(stopBtn).toBeHidden({ timeout: 30000 })
      await writeAtomic(join(hold, 'release'), 'after-paused-stop').catch(() => undefined)

      // Expand queue if collapsed and verify Paused drafts / Paused tag is visible.
      const expandBtn = p.getByRole('button', { name: /paused drafts|up next/i }).first()
      if (await expandBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
        const ariaExpanded = await expandBtn.getAttribute('aria-expanded')
        if (ariaExpanded === 'false') {
          await expandBtn.click()
        }
      }
      await expect(p.getByText(/paused/i).first()).toBeVisible({ timeout: 15000 })
      await p.waitForTimeout(1500)

      const preResumeEvs = await readAcpEvents(h.server.acpEventLogPath)
      const p1Auto = countMarkerStarts(preResumeEvs, p1Tok)
      const p2Auto = countMarkerStarts(preResumeEvs, p2Tok)

      // Manually resume/send the first paused draft via its Send button (or More -> Send).
      const p1Row = p.locator('li, [data-sortable-id], div').filter({ hasText: p1Tok }).last()
      const sendRowBtn = p.getByRole('button', { name: /^Send$/i }).first()
      if (await sendRowBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await sendRowBtn.click()
      } else {
        await p1Row.locator('button[aria-haspopup="menu"]').first().click()
        await p
          .getByRole('menuitem', { name: /^Send$/i })
          .first()
          .click()
      }

      await expect
        .poll(async () => countMarkerStarts(await readAcpEvents(h.server.acpEventLogPath), p1Tok), {
          timeout: 30000,
          intervals: [250, 500]
        })
        .toBe(1)
      await expect(stopBtn)
        .toBeHidden({ timeout: 20000 })
        .catch(() => undefined)
      await p.waitForTimeout(1000)

      const p1Res = await classifyMessage(p, h.server.acpEventLogPath, p1Tok)
      const p2Res = await classifyMessage(p, h.server.acpEventLogPath, p2Tok)
      results.push({
        format,
        pattern: 'queue_two_stop_resume',
        round,
        sessionId: sid,
        stopApplied: p1Auto === 0 && p2Auto === 0,
        messages: {
          p1: {
            ...p1Res,
            marker: p1Tok,
            detail: `autoStartsBeforeResume=${p1Auto}`
          },
          p2: {
            ...p2Res,
            marker: p2Tok,
            detail: `autoStartsBeforeResume=${p2Auto}; ${p2Res.detail ?? ''}`
          }
        }
      })

      // Clean up p2 by removing it from the queue so next round starts clean.
      await cleanupPausedQueueRows(p)
      markRoundEnd('queue_two_stop_resume', round, sid)
    }

    // Pattern B2: Queue 2 while running -> click Stop immediately on optimistic DOM while
    // input/submit may still be in flight -> each message must settle as either Paused(0) or
    // Executed(1), never stuck in unpaused Up next, never lost, never duplicated.
    for (let round = 1; round <= PAUSED_CHECK_ROUNDS_PER_FORMAT; round += 1) {
      const sid = sids[0]!
      const p0Tok = `qpr-p0-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const p1Tok = `qpr-p1-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const p2Tok = `qpr-p2-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const hold = join(h.tmpRoot, `qpr-hold-${getCaseRng(test.info()).uuid()}`)

      await h.navigateToSession(sid)
      markRoundStart('queue_two_stop_racing_submit', round, sid)
      await composer.fill(`[MARK:${p0Tok}] [SCRIPTED:HOLD:${hold}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect.poll(() => existsSync(join(hold, 'entered')), { timeout: 30000 }).toBe(true)

      await composer.fill(`[MARK:${p1Tok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 15000 })
      await sendBtn.click()

      await composer.fill(`[MARK:${p2Tok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 15000 })
      await sendBtn.click()

      await pageWaitForQueueText(p, p1Tok, p2Tok)
      await expect(stopBtn).toBeVisible({ timeout: 15000 })
      await stopBtn.click()
      await expect(stopBtn).toBeHidden({ timeout: 30000 })
      await writeAtomic(join(hold, 'release'), 'after-racing-stop').catch(() => undefined)

      // Expand queue if collapsed so paused tags are observable.
      const expandQueueIfCollapsed = async () => {
        const expandBtn = p.getByRole('button', { name: /paused drafts|up next/i }).first()
        if (await expandBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
          const ariaExpanded = await expandBtn.getAttribute('aria-expanded')
          if (ariaExpanded === 'false') {
            await expandBtn.click().catch(() => undefined)
          }
        }
      }

      const settledState = (s: MsgState) => s === 'executed' || s === 'queued-paused-visible'
      await expect
        .poll(
          async () => {
            await expandQueueIfCollapsed()
            const r1 = await classifyMessage(p, h.server.acpEventLogPath, p1Tok)
            const r2 = await classifyMessage(p, h.server.acpEventLogPath, p2Tok)
            return settledState(r1.state) && settledState(r2.state)
          },
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true)
        .catch(() => undefined)
      await expect(stopBtn)
        .toBeHidden({ timeout: 20000 })
        .catch(() => undefined)
      await expandQueueIfCollapsed()

      const p1Res = await classifyMessage(p, h.server.acpEventLogPath, p1Tok)
      const p2Res = await classifyMessage(p, h.server.acpEventLogPath, p2Tok)
      const allRows = await readQueueRows(p)
      const leftoverRows = allRows.filter(
        (row) => !row.text.includes(`[MARK:${p1Tok}]`) && !row.text.includes(`[MARK:${p2Tok}]`)
      )
      console.log(
        '[queue-drain-pattern-b2]',
        JSON.stringify({ format, round, p1: p1Res, p2: p2Res, leftoverRows })
      )
      results.push({
        format,
        pattern: 'queue_two_stop_racing_submit',
        round,
        sessionId: sid,
        stopApplied: true,
        leftoverRows,
        messages: {
          p1: { ...p1Res, marker: p1Tok },
          p2: { ...p2Res, marker: p2Tok }
        }
      })

      await cleanupPausedQueueRows(p)
      markRoundEnd('queue_two_stop_racing_submit', round, sid)
    }

    // Pattern C: Exact soak Op 3 (Stop) -> switch away & back -> Op 4 (send q1, queue q2, wait 400ms, release q1).
    for (let round = 1; round <= ROUNDS_PER_FORMAT; round += 1) {
      const sid = sids[round % sids.length]!
      const otherSid = sids[(round + 1) % sids.length]!
      const stopTok = `sc-stop-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const q1Tok = `sc-q1-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const q2Tok = `sc-q2-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 6)}`
      const stopHold = join(h.tmpRoot, `sc-stop-hold-${getCaseRng(test.info()).uuid()}`)
      const q1Hold = join(h.tmpRoot, `sc-q1-hold-${getCaseRng(test.info()).uuid()}`)
      const rel = `screl-${getCaseRng(test.info()).uuid().slice(0, 6)}`

      await h.navigateToSession(sid)
      markRoundStart('soak_exact_400ms_race', round, sid)
      await composer.fill(`[MARK:${stopTok}] [SCRIPTED:HOLD:${stopHold}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect.poll(() => existsSync(join(stopHold, 'entered')), { timeout: 30000 }).toBe(true)
      await expect(stopBtn).toBeVisible({ timeout: 15000 })
      await stopBtn.click()
      await expect(stopBtn).toBeHidden({ timeout: 30000 })
      await writeAtomic(join(stopHold, 'release'), 'after-stop').catch(() => undefined)

      // Switch away to another session and back (like soak rounds between Op 3 and Op 4).
      await h.navigateToSession(otherSid)
      await h.navigateToSession(sid)

      await composer.fill(`[MARK:${q1Tok}] [SCRIPTED:HOLD:${q1Hold}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect.poll(() => existsSync(join(q1Hold, 'entered')), { timeout: 30000 }).toBe(true)

      await composer.fill(`[MARK:${q2Tok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 15000 })
      await sendBtn.click()
      // Exact soak timing: wait only 400ms before releasing q1 (do NOT wait for queue row DOM first).
      await p.waitForTimeout(400)
      await writeAtomic(join(q1Hold, 'release'), rel)
      await expect(
        viewport.getByText(`Hold released: ${rel}`, { exact: false }).first()
      ).toBeVisible({
        timeout: 45000
      })

      const clearMs = await waitForStartsAndQueueClear(p, h.server.acpEventLogPath, [q1Tok, q2Tok])
      await expect(stopBtn)
        .toBeHidden({ timeout: 20000 })
        .catch(() => undefined)

      results.push({
        format,
        pattern: 'soak_exact_400ms_race',
        round,
        sessionId: sid,
        stopApplied: true,
        messages: {
          q1: {
            marker: q1Tok,
            queueRowClearMs: clearMs[q1Tok] ?? null,
            ...(await classifyMessage(p, h.server.acpEventLogPath, q1Tok))
          },
          q2: {
            marker: q2Tok,
            queueRowClearMs: clearMs[q2Tok] ?? null,
            ...(await classifyMessage(p, h.server.acpEventLogPath, q2Tok))
          }
        }
      })
      markRoundEnd('soak_exact_400ms_race', round, sid)
    }
    console.log(`[queue-drain-summary-${format}]`, JSON.stringify(results, null, 2))
    await writeFile(
      test.info().outputPath(`queue-drain-summary-${format}.json`),
      JSON.stringify(results, null, 2),
      'utf8'
    ).catch(() => undefined)

    // Assert every Pattern A and Pattern C message executed once and left zero queue rows.
    const patternAFailures = results
      .filter((r) => r.pattern === 'stop_then_queue_drain' || r.pattern === 'soak_exact_400ms_race')
      .flatMap((r) =>
        Object.entries(r.messages)
          .filter(([, m]) => m.state !== 'executed' || m.acpStarts !== 1)
          .map(
            ([key, m]) =>
              `${r.format} ${r.pattern} r${r.round} ${key}: ${m.state} (starts=${m.acpStarts}) ${m.detail ?? ''}`
          )
      )
    const patternBFailures = results
      .filter((r) => r.pattern === 'queue_two_stop_resume')
      .flatMap((r) => {
        const errs: string[] = []
        if (!r.stopApplied)
          errs.push(`${r.format} r${r.round}: paused draft auto-executed before manual resume`)
        if (r.messages.p1!.state !== 'executed' || r.messages.p1!.acpStarts !== 1) {
          errs.push(
            `${r.format} r${r.round} p1: expected executed(1,0 rows), got ${r.messages.p1!.state}(starts=${r.messages.p1!.acpStarts}) ${r.messages.p1!.detail ?? ''}`
          )
        }
        if (r.messages.p2!.state !== 'queued-paused-visible' || r.messages.p2!.acpStarts !== 0) {
          errs.push(
            `${r.format} r${r.round} p2: expected queued-paused-visible(0,1 paused row), got ${r.messages.p2!.state}(starts=${r.messages.p2!.acpStarts}) ${r.messages.p2!.detail ?? ''}`
          )
        }
        return errs
      })

    const patternB2Failures = results
      .filter((r) => r.pattern === 'queue_two_stop_racing_submit')
      .flatMap((r) => {
        const errs = Object.entries(r.messages)
          .filter(
            ([, m]) =>
              !(
                (m.state === 'executed' && m.acpStarts === 1) ||
                (m.state === 'queued-paused-visible' && m.acpStarts === 0)
              )
          )
          .map(
            ([key, m]) =>
              `${r.format} r${r.round} ${key}: expected executed(1,0 rows) or queued-paused-visible(0,1 paused row), got ${m.state}(starts=${m.acpStarts}) ${m.detail ?? ''}`
          )
        if (r.leftoverRows && r.leftoverRows.length > 0) {
          errs.push(
            `${r.format} r${r.round}: leftover rows from prior rounds: ${JSON.stringify(r.leftoverRows)}`
          )
        }
        return errs
      })

    expect(
      patternAFailures,
      `${format} Pattern A (stop -> send q1 -> queue q2,q3 -> drain)`
    ).toEqual([])
    expect(
      patternBFailures,
      `${format} Pattern B1 (committed queue 2 -> stop -> paused UI -> manual resume 1st)`
    ).toEqual([])
    expect(
      patternB2Failures,
      `${format} Pattern B2 (in-flight queue 2 -> stop -> each paused(0,1 row) or executed(1,0 rows))`
    ).toEqual([])
    expect(h.pageErrors).toEqual([])
    expect(h.reactErrors).toEqual([])
  } catch (err) {
    failed = true
    await saveOnce(`failure-queue-drain-${format}`, err)
    throw err
  } finally {
    await h.dispose(failed, () => saveOnce(`timeout-queue-drain-${format}`))
  }
}

test('main desktop cloud queue drain (roost): stop-then-queue and paused queue UI/resume', async () => {
  await runQueueDrainForFormat('roost')
})

test('main desktop cloud queue drain (loro): stop-then-queue and paused queue UI/resume', async () => {
  await runQueueDrainForFormat('loro')
})

async function pageWaitForQueueText(page: Page, tokA: string, tokB: string): Promise<void> {
  // Expand the queue panel if collapsed so both queued items are visible in DOM checks.
  const trigger = page.getByRole('button', { name: /up next|paused drafts|\d+\s+queued/i }).first()
  await expect(trigger).toBeVisible({ timeout: 15000 })
  if ((await trigger.getAttribute('aria-expanded')) === 'false') {
    await trigger.click()
  }
  await expect(page.getByText(`[MARK:${tokA}]`, { exact: false }).first()).toBeVisible({
    timeout: 15000
  })
  await expect(page.getByText(`[MARK:${tokB}]`, { exact: false }).first()).toBeVisible({
    timeout: 15000
  })
}
