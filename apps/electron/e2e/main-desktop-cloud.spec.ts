import { createHash, randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  test,
  expect,
  _electron,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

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
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

// Roost history/send/stop must never fall back to legacy desktopWorkspace.roost* or next* RPCs.
const FORBIDDEN_ROOST_READ_SEND_OPS: RegExp[] = [
  /^next[A-Z]/,
  /^roost(Read|Observe|Accept|Replace|Count|Lookup|Compare|Apply|Respond|Send|Stop|Cancel)/
]

test.setTimeout(240000)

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

function isForbiddenRoostFallbackOp(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const stripped = trimmed.includes('.') ? trimmed.slice(trimmed.indexOf('.') + 1) : trimmed
  return FORBIDDEN_ROOST_READ_SEND_OPS.some(
    (pattern) => pattern.test(trimmed) || pattern.test(stripped)
  )
}

function findForbiddenRoostFallbackRpcs(lines: string[], sessionId?: string): string[] {
  const hits: string[] = []
  for (const record of parseTraceRecords(lines)) {
    const fields = record.fields ?? {}
    const recSession =
      typeof record.session_id === 'string'
        ? record.session_id
        : typeof fields.session_id === 'string'
          ? fields.session_id
          : ''
    if (sessionId && recSession && recSession !== sessionId) continue
    for (const candidate of [record.method, fields.method, fields.op, fields.action]) {
      if (typeof candidate === 'string' && isForbiddenRoostFallbackOp(candidate)) {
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

async function readDaemonTrace(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const contents = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
  return contents.join('').split('\n').filter(Boolean)
}

async function readAcpEvents(eventLogPath: string): Promise<AcpEvent[]> {
  if (!existsSync(eventLogPath)) return []
  const raw = await readFile(eventLogPath, 'utf8')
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

async function closeDesktopApp(app: ElectronApplication, quitTimeoutMs = 20000): Promise<void> {
  const child = app.process()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    if (process.platform !== 'win32' && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
        return
      } catch {
        // Fall through to killing the direct child pid.
      }
    }
    child.kill('SIGKILL')
  }, quitTimeoutMs)
  try {
    await app.close()
  } finally {
    clearTimeout(timer)
  }
  expect(timedOut, `Desktop did not quit within ${quitTimeoutMs}ms`).toBe(false)
  expect(child.signalCode).toBeNull()
  expect(child.exitCode).toBe(0)
}

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

interface CloudDesktopFixture {
  readonly tmpRoot: string
  readonly dataDir: string
  readonly homeDir: string
  readonly profileDir: string
  readonly xdgStateDir: string
  readonly consoleLogPath: string
  readonly url: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly acpEventLogPath: string
  readonly projectDir: string
  readonly email: string
  readonly password: string
  readonly userId: string
  readonly pageErrors: string[]
  readonly reactErrors: string[]
  readonly canonicalBusyErrors: string[]
  app?: ElectronApplication
  page?: Page
  launch(): Promise<Page>
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(options?: { roost?: boolean }): Promise<void>
  configure(options?: { extraAcpArgs?: string[] }): Promise<{ projectName: string }>
  signInAndOpenWorkspace(options?: { roost?: boolean }): Promise<Page>
  saveFailureArtifacts(prefix: string): Promise<void>
  dispose(failed: boolean): Promise<void>
}

async function createPlaintextCloudDesktop(): Promise<CloudDesktopFixture> {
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
    testAccount: { email, password, userId }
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

  // Electron net.fetch and the built file:// renderer send opaque origins.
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
  box.own(async () => {
    requests.unsubscribe(observe)
  })

  const fixture: CloudDesktopFixture = {
    tmpRoot,
    dataDir,
    homeDir,
    profileDir,
    xdgStateDir,
    consoleLogPath,
    url,
    workspaceId,
    workspaceSlug,
    acpEventLogPath: server.acpEventLogPath,
    projectDir: server.projectDir,
    email,
    password,
    userId,
    pageErrors: [],
    reactErrors: [],
    canonicalBusyErrors: [],
    async launch() {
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

      const app = await _electron.launch({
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
      fixture.app = app

      const electronCtx = app.context()
      electronCtx.on('weberror', (err) => {
        fixture.pageErrors.push(err.error().message)
      })
      electronCtx.on('console', (msg) => {
        const text = msg.text()
        if (
          msg.type() === 'error' &&
          /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
        ) {
          fixture.reactErrors.push(text)
        }
        if (msg.type() === 'error' && /CanonicalClientError:\s*busy/i.test(text)) {
          fixture.canonicalBusyErrors.push(text)
        }
        void appendFile(consoleLogPath, `[${msg.type()}] ${text}\n`)
      })

      const page = await app.firstWindow({ timeout: 60000 })
      fixture.page = page
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
      expect(
        await page.evaluate(
          () =>
            (
              window as unknown as {
                __LODY_CLOUD_ENDPOINTS__?: { VITE_CONVEX_DEPLOY_URL?: string }
              }
            ).__LODY_CLOUD_ENDPOINTS__?.VITE_CONVEX_DEPLOY_URL
        )
      ).toBe(url)
      await expect
        .poll(() => fixture.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
        .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
      expect(await fixture.invoke('app.getAppServerCutoverSwitch')).toMatchObject({
        enabled: true,
        cloudCanonicalEnabled: true
      })
      return page
    },
    async invoke<T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T> {
      const page = fixture.page!
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'))
      return page.evaluate(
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
      const page = fixture.page!
      return page.evaluate(
        ({ method, args }) =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
            }
          ).__LODY_E2E_BRIDGE__[method](...args),
        { method, args }
      ) as Promise<T>
    },
    async presetPage({ roost = true } = {}) {
      const page = fixture.page!
      await page.evaluate((enableRoost) => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', enableRoost ? 'true' : 'false')
      }, roost)
      await page.reload()
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    },
    async configure(options) {
      const page = fixture.page!
      await expect.poll(() => fixture.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
      const project = await fixture.bridge<{ name: string }>('addLocalProject', server.projectDir)
      await fixture.bridge('seedCustomAgent', {
        name: 'Desktop Scripted ACP',
        command: scriptedAcpBin,
        args: ['--event-log', server.acpEventLogPath, ...(options?.extraAcpArgs ?? [])]
      })
      const pick = page.getByRole('button', { name: 'Select a project' })
      if (await pick.isVisible().catch(() => false)) {
        await pick.click()
        await page.getByPlaceholder('Search projects').fill(project.name)
        await page.getByText(project.name, { exact: true }).first().click({ timeout: 5000 })
      }
      await expect(page.getByRole('button', { name: project.name, exact: true })).toBeVisible({
        timeout: 15000
      })
      return { projectName: project.name }
    },
    async signInAndOpenWorkspace({ roost = true } = {}) {
      const page = await fixture.launch()
      const login = await fixture.invoke<{ data?: { user?: { id?: string } } }>(
        'auth.signInWithDevEmailPassword',
        { email, password, rememberMe: true }
      )
      expect(login.data?.user?.id).toBe(userId)
      expect(await fixture.invoke('auth.getLoginState')).toMatchObject({
        phase: 'authenticated',
        session: { user: { id: userId } }
      })
      await fixture.invoke('auth.setActive', { organizationId: workspaceId })
      await fixture.presetPage({ roost })
      await page.waitForFunction(
        () =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
            }
          ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
        undefined,
        { timeout: 45000 }
      )
      await fixture.bridge('navigate', `/${workspaceSlug}/chat`)
      await expect
        .poll(() => fixture.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async saveFailureArtifacts(prefix: string) {
      for (const [index, win] of (fixture.app?.windows() ?? []).entries()) {
        const shotPath = test.info().outputPath(`${prefix}-${index}.png`)
        await win
          .screenshot({ path: shotPath, timeout: 5000 })
          .then(() =>
            test
              .info()
              .attach(`${prefix}-${index}.png`, { path: shotPath, contentType: 'image/png' })
          )
          .catch(() => undefined)
      }
      if (existsSync(join(dataDir, 'logs'))) {
        await cp(join(dataDir, 'logs'), test.info().outputPath('logs'), {
          recursive: true
        }).catch(() => undefined)
      }
      if (existsSync(consoleLogPath)) {
        await cp(consoleLogPath, test.info().outputPath('console.log')).catch(() => undefined)
      }
    },
    async dispose(failed: boolean) {
      if (fixture.app) {
        await closeDesktopApp(fixture.app).catch((closeError) => {
          if (!failed) throw closeError
        })
        fixture.app = undefined
      }
      try {
        await box.close()
      } catch (closeError) {
        if (!failed) throw closeError
      }
      if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      } else if (failed) {
        console.log('[main-desktop-cloud] preserved temp root:', tmpRoot)
      }
    }
  }

  return fixture
}

async function navigateToSession(page: Page, d: CloudDesktopFixture, sessionId: string) {
  await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${sessionId}`)
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 30000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
}

test('main desktop cloud: plaintext workspace Roost login, sidebar, history, send, streaming reply, stop, and cold restart', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: true })
    const { projectName } = await d.configure()

    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const stopButton = page.getByTestId('composer-stop')

    // 1. Create a Roost session on the plaintext cloud workspace and send the first message.
    const firstToken = `cloud-first-${randomUUID()}`
    await composer.fill(`[MARK:${firstToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const roostSessionId = routePath(page).split('/').at(-1)!

    const viewport = page.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport.getByText(`Echo: [MARK:${firstToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    // 2. Verify sidebar lists the created Roost session under its project group.
    await expect(page.locator('[data-sidebar-empty-state]')).toHaveCount(0)
    const projectGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    await expect(projectGroup).toBeVisible({ timeout: 20000 })
    const sessionRow = projectGroup.getByText('Synthetic Session Title', { exact: false }).first()
    await expect(sessionRow).toBeVisible({ timeout: 20000 })

    // 3. Reload the session page so existing Roost history is opened through canonical view/watch.
    const traceBeforeOpen = (await readDaemonTrace(d.dataDir)).length
    await d.presetPage({ roost: true })
    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await navigateToSession(page, d, roostSessionId)
    const openedViewport = page.locator('[data-conversation-scroll-engine]')
    await expect(
      openedViewport.getByText(`[MARK:${firstToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      openedViewport.getByText(`Echo: [MARK:${firstToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    await expect
      .poll(
        async () => {
          const methods = new Set(
            parseRpcCompleted((await readDaemonTrace(d.dataDir)).slice(traceBeforeOpen)).map(
              (e) => e.method
            )
          )
          return methods.has('workspace/attach') && methods.has('view/watch')
        },
        { timeout: 20000 }
      )
      .toBe(true)

    // 4. Send a held message and assert the intermediate streaming chunk renders BEFORE release.
    const holdBarrier = join(d.tmpRoot, `cloud-stream-hold-${randomUUID()}`)
    const streamToken = `cloud-stream-${randomUUID()}`
    const releaseToken = `cloud-release-${randomUUID()}`
    const traceBeforeSend = (await readDaemonTrace(d.dataDir)).length

    await composer.fill(`[MARK:${streamToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect.poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    await expect(stopButton).toBeVisible({ timeout: 15000 })
    await expect(openedViewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })
    await expect(
      openedViewport.getByText(`Hold released: ${releaseToken}`, { exact: false })
    ).toHaveCount(0)

    await writeAtomic(join(holdBarrier, 'release'), releaseToken)
    await expect(
      openedViewport.getByText(`Hold released: ${releaseToken}`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(stopButton).toBeHidden({ timeout: 20000 })

    await expect
      .poll(
        async () =>
          parseRpcCompleted((await readDaemonTrace(d.dataDir)).slice(traceBeforeSend)).some(
            (e) => e.method === 'input/submit'
          ),
        { timeout: 20000 }
      )
      .toBe(true)

    // 5. Send another held message and stop it via the real composer Stop button.
    const stopBarrier = join(d.tmpRoot, `cloud-stop-hold-${randomUUID()}`)
    const stopToken = `cloud-stop-${randomUUID()}`
    const eventsBeforeStop = (await readAcpEvents(d.acpEventLogPath)).length
    const traceBeforeStop = (await readDaemonTrace(d.dataDir)).length

    await composer.fill(`[MARK:${stopToken}] [SCRIPTED:HOLD:${stopBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect.poll(() => existsSync(join(stopBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    const stopAcpSessionId = (await readFile(join(stopBarrier, 'entered'), 'utf8')).trim()
    expect(stopAcpSessionId.length).toBeGreaterThan(0)
    // Wait until the new turn's streaming assistant chunk renders so activeAssistantTurnId
    // is populated (avoiding the early-Stop race where resolveSessionStopAction falls back
    // to the previous finished turn's assistant ID and stopTurn's 'stale' outcome is ignored).
    await expect(openedViewport.getByText('Hold started.', { exact: false })).toHaveCount(2, {
      timeout: 20000
    })
    await expect(stopButton).toBeVisible({ timeout: 15000 })
    await stopButton.click()
    await expect(stopButton).toBeHidden({ timeout: 25000 })

    await expect
      .poll(
        async () => {
          const events = (await readAcpEvents(d.acpEventLogPath)).slice(eventsBeforeStop)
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
          parseRpcCompleted((await readDaemonTrace(d.dataDir)).slice(traceBeforeStop)).some(
            (e) => e.method === 'turn/stop'
          ),
        { timeout: 20000 }
      )
      .toBe(true)

    // Assert Roost history open, send, and stop used canonical RPCs without falling back to legacy roost*/next* ops.
    const beforeRestartTrace = (await readDaemonTrace(d.dataDir)).slice(traceBeforeOpen)
    const beforeRestartMethods = Array.from(
      new Set(parseRpcCompleted(beforeRestartTrace).map((e) => e.method))
    ).sort()
    const beforeRestartOps = extractClientExecuteOps(beforeRestartTrace)
    console.log(
      `[main-desktop-cloud] roost before-restart rpcs=${beforeRestartMethods.join(',')} clientExecuteOps=${beforeRestartOps.join(',') || 'none'}`
    )
    expect(beforeRestartMethods).toEqual(
      expect.arrayContaining(['workspace/attach', 'view/watch', 'input/submit', 'turn/stop'])
    )
    expect(findForbiddenRoostFallbackRpcs(beforeRestartTrace, roostSessionId)).toEqual([])

    // 6. Cold restart Electron + lody-app-server against the exact same dataDir/profileDir.
    const traceCountBeforeRestart = (await readDaemonTrace(d.dataDir)).length
    await closeDesktopApp(d.app!)
    d.app = undefined

    const restartedPage = await d.launch()
    await restartedPage.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })

    const restartedGroup = restartedPage
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    await expect(restartedGroup).toBeVisible({ timeout: 25000 })
    await expect(
      restartedGroup.getByText('Synthetic Session Title', { exact: false }).first()
    ).toBeVisible({
      timeout: 25000
    })

    await navigateToSession(restartedPage, d, roostSessionId)
    const restartedViewport = restartedPage.locator('[data-conversation-scroll-engine]')
    await expect(
      restartedViewport.getByText(`Echo: [MARK:${firstToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      restartedViewport.getByText(`Hold released: ${releaseToken}`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      restartedViewport.getByText(`[MARK:${stopToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    const afterRestartTrace = (await readDaemonTrace(d.dataDir)).slice(traceCountBeforeRestart)
    const afterRestartMethods = Array.from(
      new Set(parseRpcCompleted(afterRestartTrace).map((e) => e.method))
    ).sort()
    const afterRestartOps = extractClientExecuteOps(afterRestartTrace)
    console.log(
      `[main-desktop-cloud] roost after-restart rpcs=${afterRestartMethods.join(',')} clientExecuteOps=${afterRestartOps.join(',') || 'none'}`
    )
    expect(afterRestartMethods).toEqual(expect.arrayContaining(['workspace/attach', 'view/watch']))
    expect(findForbiddenRoostFallbackRpcs(afterRestartTrace, roostSessionId)).toEqual([])

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-roost')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: legacy historyBackend=loro session coexists with Roost, opens, sends, replies, and persists across cold restart', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    // 1. Sign in with Roost enabled and create a companion Roost session in the workspace.
    const page = await d.signInAndOpenWorkspace({ roost: true })
    const { projectName } = await d.configure()

    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')

    const roostToken = `cloud-companion-roost-${randomUUID()}`
    await composer.fill(`[MARK:${roostToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const roostSessionId = routePath(page).split('/').at(-1)!
    const viewport = page.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport.getByText(`Echo: [MARK:${roostToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    // 2. Disable Roost creation temporarily to create a real legacy historyBackend=loro session
    //    in the exact same plaintext cloud workspace.
    await d.presetPage({ roost: false })
    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })

    const pick = page.getByRole('button', { name: 'Select a project' })
    if (await pick.isVisible().catch(() => false)) {
      await pick.click()
      await page.getByPlaceholder('Search projects').fill(projectName)
      await page.getByText(projectName, { exact: true }).first().click({ timeout: 5000 })
    }
    await expect(page.getByRole('button', { name: projectName, exact: true })).toBeVisible({
      timeout: 15000
    })

    const legacyFirstToken = `cloud-legacy-loro-first-${randomUUID()}`
    await expect(composer).toBeEditable({ timeout: 20000 })
    await composer.fill(`[MARK:${legacyFirstToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const loroSessionId = routePath(page).split('/').at(-1)!
    expect(loroSessionId).not.toBe(roostSessionId)
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${legacyFirstToken}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    // 3. Re-enable Roost (normal Lody Next mode), reload, open the existing legacy Loro session,
    //    and confirm history renders and a follow-up send receives a live ACP reply.
    await d.presetPage({ roost: true })
    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })

    const projectGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    await expect(projectGroup).toBeVisible({ timeout: 25000 })
    await expect(projectGroup.getByText('Synthetic Session Title', { exact: false })).toHaveCount(
      2,
      { timeout: 25000 }
    )

    await navigateToSession(page, d, loroSessionId)
    const loroViewport = page.locator('[data-conversation-scroll-engine]')
    await expect(
      loroViewport.getByText(`Echo: [MARK:${legacyFirstToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })

    const eventsBeforeFollowup = (await readAcpEvents(d.acpEventLogPath)).length
    const legacyFollowupToken = `cloud-legacy-loro-followup-${randomUUID()}`
    await composer.fill(`[MARK:${legacyFollowupToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect(
      loroViewport.getByText(`Echo: [MARK:${legacyFollowupToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect
      .poll(
        async () => {
          const events = (await readAcpEvents(d.acpEventLogPath)).slice(eventsBeforeFollowup)
          return (
            events.some(
              (row) => row.event === 'prompt-start' && row.marker === legacyFollowupToken
            ) &&
            events.some((row) => row.event === 'prompt-end' && row.marker === legacyFollowupToken)
          )
        },
        { timeout: 25000 }
      )
      .toBe(true)

    // Verify companion Roost session still opens on canonical path without roost* fallback.
    const traceBeforeRoostOpen = (await readDaemonTrace(d.dataDir)).length
    await navigateToSession(page, d, roostSessionId)
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostToken}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })
    const roostOpenTrace = (await readDaemonTrace(d.dataDir)).slice(traceBeforeRoostOpen)
    expect(findForbiddenRoostFallbackRpcs(roostOpenTrace, roostSessionId)).toEqual([])

    // 4. Cold restart against the exact same dataDir/profileDir and verify both sessions persist.
    await closeDesktopApp(d.app!)
    d.app = undefined

    const restartedPage = await d.launch()
    await restartedPage.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })

    await navigateToSession(restartedPage, d, loroSessionId)
    const restartedLoroViewport = restartedPage.locator('[data-conversation-scroll-engine]')
    await expect(
      restartedLoroViewport.getByText(`Echo: [MARK:${legacyFirstToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      restartedLoroViewport
        .getByText(`Echo: [MARK:${legacyFollowupToken}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    const traceBeforeRoostRestart = (await readDaemonTrace(d.dataDir)).length
    await navigateToSession(restartedPage, d, roostSessionId)
    await expect(
      restartedPage
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostToken}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })
    const roostRestartTrace = (await readDaemonTrace(d.dataDir)).slice(traceBeforeRoostRestart)
    expect(findForbiddenRoostFallbackRpcs(roostRestartTrace, roostSessionId)).toEqual([])

    const allMethods = Array.from(
      new Set(parseRpcCompleted(await readDaemonTrace(d.dataDir)).map((e) => e.method))
    ).sort()
    console.log(
      `[main-desktop-cloud] legacy-loro+roost rpcs=${allMethods.join(',')} roost=${roostSessionId} loro=${loroSessionId}`
    )
    expect(allMethods).toEqual(expect.arrayContaining(['workspace/attach', 'view/watch']))

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-legacy-loro')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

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

/** Build a valid 1x1 RGB PNG with deterministic unique bytes for byte-parity tests. */
function makeSolidPng(r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const raw = Buffer.from([0, r & 0xff, g & 0xff, b & 0xff])
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function waitForRuntimeReady(page: Page): Promise<void> {
  await page.waitForFunction(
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

async function setQueuePrefsAndReload(
  page: Page,
  d: CloudDesktopFixture,
  sessionId: string,
  prefs: { behavior: 'queue' | 'guide'; forceInterrupt?: boolean }
): Promise<void> {
  await page.evaluate(
    ({ behavior, forceInterrupt }) => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'true')
      localStorage.setItem('lody-queued-message-behavior', JSON.stringify(behavior))
      localStorage.setItem('lody-steer-force-interrupt', JSON.stringify(forceInterrupt))
    },
    { behavior: prefs.behavior, forceInterrupt: prefs.forceInterrupt ?? false }
  )
  await page.reload()
  await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
  await waitForRuntimeReady(page)
  await navigateToSession(page, d, sessionId)
}

async function createAndOpenCloudRoostSession(
  d: CloudDesktopFixture,
  opts: { behavior?: 'queue' | 'guide'; forceInterrupt?: boolean; extraAcpArgs?: string[] } = {}
): Promise<{ page: Page; sessionId: string; projectName: string; seedToken: string }> {
  const page = await d.signInAndOpenWorkspace({ roost: true })
  const { projectName } = await d.configure({ extraAcpArgs: opts.extraAcpArgs })
  const composer = page.locator(COMPOSER_SELECTOR).first()
  const sendButton = page.getByTestId('composer-send')

  const seedToken = `cloud-seed-${randomUUID()}`
  await composer.fill(`[MARK:${seedToken}]`)
  await expect(sendButton).toBeEnabled({ timeout: 15000 })
  await sendButton.click()

  await expect
    .poll(() => routePath(page), { timeout: 30000 })
    .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
  const sessionId = routePath(page).split('/').at(-1)!
  await expect(
    page
      .locator('[data-conversation-scroll-engine]')
      .getByText(`Echo: [MARK:${seedToken}]`, { exact: false })
      .first()
  ).toBeVisible({ timeout: 30000 })

  await setQueuePrefsAndReload(page, d, sessionId, {
    behavior: opts.behavior ?? 'queue',
    forceInterrupt: opts.forceInterrupt ?? false
  })
  return { page, sessionId, projectName, seedToken }
}

async function restartIntoSession(d: CloudDesktopFixture, sessionId: string): Promise<Page> {
  if (d.app) {
    await closeDesktopApp(d.app)
    d.app = undefined
  }
  const page = await d.launch()
  await waitForRuntimeReady(page)
  await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
  await expect
    .poll(() => d.bridge('getState'), { timeout: 45000 })
    .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })
  await navigateToSession(page, d, sessionId)
  return page
}

async function readAttachmentJsonFromViewport(
  page: Page,
  marker: string
): Promise<{
  images: number
  imgB64Len: number
  links: string[]
  imageDigests: Array<{ mimeType: string; b64Len: number; byteLen: number; sha256: string }>
  fileDigests: Array<{ name: string; exists: boolean; byteLen: number; sha256: string }>
}> {
  const viewport = page.locator('[data-conversation-scroll-engine]')
  let parsed: Record<string, unknown> | null = null
  await expect
    .poll(
      async () => {
        const texts = await viewport.evaluateAll((nodes) =>
          nodes.map((node) => node.textContent ?? '')
        )
        const combined = texts.join('\n')
        const markerPos = combined.indexOf(marker)
        if (markerPos < 0) return false
        const tail = combined.slice(markerPos)
        const jsonIdx = tail.indexOf('ATTACHMENTS_JSON:')
        if (jsonIdx < 0) return false
        const raw = tail.slice(jsonIdx + 'ATTACHMENTS_JSON:'.length)
        const start = raw.indexOf('{')
        if (start < 0) return false
        let depth = 0
        for (let i = start; i < raw.length; i += 1) {
          const ch = raw[i]
          if (ch === '{') depth += 1
          else if (ch === '}') {
            depth -= 1
            if (depth === 0) {
              try {
                parsed = JSON.parse(raw.slice(start, i + 1)) as Record<string, unknown>
                return true
              } catch {
                return false
              }
            }
          }
        }
        return false
      },
      { timeout: 35000, intervals: [150, 300, 500] }
    )
    .toBe(true)
  return parsed as unknown as {
    images: number
    imgB64Len: number
    links: string[]
    imageDigests: Array<{ mimeType: string; b64Len: number; byteLen: number; sha256: string }>
    fileDigests: Array<{ name: string; exists: boolean; byteLen: number; sha256: string }>
  }
}

test('main desktop cloud: immediate stop before first reply chunk cancels ACP and does not resume after cold restart', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const { page, sessionId } = await createAndOpenCloudRoostSession(d, { behavior: 'queue' })
    const traceStart = (await readDaemonTrace(d.dataDir)).length
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const stopButton = page.getByTestId('composer-stop')

    const stopBarrier = join(d.tmpRoot, `cloud-imm-stop-${randomUUID()}`)
    const stopToken = `cloud-imm-stop-${randomUUID()}`
    const eventsBefore = (await readAcpEvents(d.acpEventLogPath)).length
    const traceBefore = (await readDaemonTrace(d.dataDir)).length

    await composer.fill(`[MARK:${stopToken}] [SCRIPTED:HOLD:${stopBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    // Intentionally click Stop immediately when the button appears — do NOT wait for "Hold started.".
    await expect(stopButton).toBeVisible({ timeout: 15000 })
    await stopButton.click()
    await expect(stopButton).toBeHidden({ timeout: 25000 })

    await expect
      .poll(
        async () => {
          const events = (await readAcpEvents(d.acpEventLogPath)).slice(eventsBefore)
          const starts = events.filter((r) => r.event === 'prompt-start' && r.marker === stopToken)
          const cancels = events.filter((r) => r.event === 'session-cancel')
          const ends = events.filter((r) => r.event === 'prompt-end' && r.marker === stopToken)
          return (
            starts.length === 1 &&
            cancels.some((c) => c.session_id === starts[0]?.session_id) &&
            ends.length === 1 &&
            ends[0]?.stop_reason === 'cancelled'
          )
        },
        { timeout: 25000 }
      )
      .toBe(true)

    const traceSlice = (await readDaemonTrace(d.dataDir)).slice(traceBefore)
    const methods = Array.from(new Set(parseRpcCompleted(traceSlice).map((e) => e.method))).sort()
    console.log(`[main-desktop-cloud] immediate-stop rpcs=${methods.join(',')}`)
    expect(methods).toEqual(expect.arrayContaining(['input/submit', 'turn/stop']))
    expect(findForbiddenRoostFallbackRpcs(traceSlice, sessionId)).toEqual([])

    // Cold restart and assert the cancelled turn does NOT auto-resume in ACP.
    const eventsAfterStop = (await readAcpEvents(d.acpEventLogPath)).length
    const restartedPage = await restartIntoSession(d, sessionId)
    await expect(restartedPage.getByTestId('composer-stop')).toBeHidden({ timeout: 15000 })
    // Give the restarted daemon a brief settle window after opening the session to prove no replay.
    await restartedPage.waitForTimeout(1500)
    const eventsAfterRestart = (await readAcpEvents(d.acpEventLogPath)).slice(eventsAfterStop)
    expect(
      eventsAfterRestart.filter((r) => r.event === 'prompt-start' && r.marker === stopToken)
    ).toHaveLength(0)

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-immediate-stop')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: queue edit, reorder, withdraw, and auto-execute on turn end', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const { page, sessionId } = await createAndOpenCloudRoostSession(d, { behavior: 'queue' })
    const traceStart = (await readDaemonTrace(d.dataDir)).length
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const stopButton = page.getByTestId('composer-stop')
    const queueRows = page.locator('[data-message-queue-row]')

    const holdBarrier = join(d.tmpRoot, `cloud-q-hold-${randomUUID()}`)
    const holdToken = `cloud-q-hold-${randomUUID()}`
    const q1Token = `cloud-q1-${randomUUID()}`
    const q1EditedToken = `cloud-q1-edited-${randomUUID()}`
    const q2Token = `cloud-q2-${randomUUID()}`
    const q3Token = `cloud-q3-${randomUUID()}`
    const releaseToken = `cloud-q-rel-${randomUUID()}`
    const eventsBefore = (await readAcpEvents(d.acpEventLogPath)).length
    const traceBefore = (await readDaemonTrace(d.dataDir)).length

    await composer.fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()
    await expect.poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText('Hold started.', { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })

    // Queue Q1, Q2, Q3 while the held turn is active.
    for (const qToken of [q1Token, q2Token, q3Token]) {
      await composer.fill(`[MARK:${qToken}]`)
      await expect(sendButton).toBeEnabled({ timeout: 15000 })
      await sendButton.click()
      await expect(queueRows.filter({ hasText: qToken })).toBeVisible({ timeout: 20000 })
    }
    await expect(queueRows).toHaveCount(3)

    // Edit Q1 in the composer and save.
    const q1Row = queueRows.filter({ hasText: q1Token })
    await q1Row.getByRole('button', { name: /^(More|更多)$/u }).click()
    await page.getByRole('menuitem', { name: /^(Edit|编辑)$/u }).click()
    await expect(page.getByTestId('composer-queue-edit-save')).toBeVisible({ timeout: 10000 })
    await composer.fill(`[MARK:${q1EditedToken}]`)
    await page.getByTestId('composer-queue-edit-save').click()
    await expect(queueRows.filter({ hasText: q1EditedToken })).toBeVisible({ timeout: 20000 })
    await expect(queueRows.filter({ hasText: q1Token })).toHaveCount(0)

    // Reorder: Move Q3 to top -> expected order [Q3, Q1-edited, Q2].
    const q3Row = queueRows.filter({ hasText: q3Token })
    await q3Row.getByRole('button', { name: /^(More|更多)$/u }).click()
    await page.getByRole('menuitem', { name: /^(Move to top|移至顶部)$/u }).click()
    await expect
      .poll(
        async () => {
          const texts = await queueRows.evaluateAll((nodes) =>
            nodes.map((n) => n.textContent ?? '')
          )
          return (
            texts.length === 3 && texts[0]!.includes(q3Token) && texts[1]!.includes(q1EditedToken)
          )
        },
        { timeout: 15000 }
      )
      .toBe(true)

    // Withdraw Q2 -> expected order [Q3, Q1-edited].
    const q2Row = queueRows.filter({ hasText: q2Token })
    await q2Row.getByRole('button', { name: /^(More|更多)$/u }).click()
    await page.getByRole('menuitem', { name: /^(Delete|删除)$/u }).click()
    await expect(queueRows).toHaveCount(2, { timeout: 15000 })
    await expect(queueRows.filter({ hasText: q2Token })).toHaveCount(0)

    // Release hold and assert auto-execution in exact order [Q3, Q1-edited] without Q2 or old Q1.
    await writeAtomic(join(holdBarrier, 'release'), releaseToken)
    const viewport = page.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport.getByText(`Hold released: ${releaseToken}`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      viewport.getByText(`Echo: [MARK:${q3Token}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(
      viewport.getByText(`Echo: [MARK:${q1EditedToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(stopButton).toBeHidden({ timeout: 25000 })

    const events = (await readAcpEvents(d.acpEventLogPath)).slice(eventsBefore)
    const qStarts = events
      .filter((r) => r.event === 'prompt-start' && r.marker)
      .map((r) => r.marker!)
    expect(qStarts).toContain(q3Token)
    expect(qStarts).toContain(q1EditedToken)
    expect(qStarts).not.toContain(q2Token)
    expect(qStarts).not.toContain(q1Token)
    expect(qStarts.indexOf(q3Token)).toBeLessThan(qStarts.indexOf(q1EditedToken))

    const traceSlice = (await readDaemonTrace(d.dataDir)).slice(traceBefore)
    const methods = Array.from(new Set(parseRpcCompleted(traceSlice).map((e) => e.method))).sort()
    console.log(
      `[main-desktop-cloud] queue-lifecycle rpcs=${methods.join(',')} acpOrder=${qStarts.join(',')}`
    )
    expect(findForbiddenRoostFallbackRpcs(traceSlice, sessionId)).toEqual([])

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-queue')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: interrupt-and-send (no-steer agent) cancels active turn and delivers new message to ACP', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    // Use load-only-v1 (no steering capability) so guide + steerForceInterrupt triggers interrupt_and_queue.
    const { page, sessionId } = await createAndOpenCloudRoostSession(d, {
      behavior: 'guide',
      forceInterrupt: true,
      extraAcpArgs: ['--behave=load-only-v1']
    })
    const traceStart = (await readDaemonTrace(d.dataDir)).length
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const viewport = page.locator('[data-conversation-scroll-engine]')

    const holdBarrierA = join(d.tmpRoot, `cloud-int-hold-a-${randomUUID()}`)
    const holdTokenA = `cloud-int-a-${randomUUID()}`
    const interruptToken = `cloud-int-new-${randomUUID()}`
    const eventsBeforeA = (await readAcpEvents(d.acpEventLogPath)).length

    await composer.fill(`[MARK:${holdTokenA}] [SCRIPTED:HOLD:${holdBarrierA}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()
    await expect
      .poll(() => existsSync(join(holdBarrierA, 'entered')), { timeout: 30000 })
      .toBe(true)
    await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })

    await composer.fill(`[MARK:${interruptToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect(
      viewport.getByText(`Echo: [MARK:${interruptToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 35000 })
    await expect
      .poll(
        async () => {
          const ev = (await readAcpEvents(d.acpEventLogPath)).slice(eventsBeforeA)
          const oldEnd = ev.find((r) => r.event === 'prompt-end' && r.marker === holdTokenA)
          const newStart = ev.find((r) => r.event === 'prompt-start' && r.marker === interruptToken)
          const newEnd = ev.find((r) => r.event === 'prompt-end' && r.marker === interruptToken)
          const cancelled = ev.some((r) => r.event === 'session-cancel')
          return (
            cancelled &&
            oldEnd?.stop_reason === 'cancelled' &&
            Boolean(newStart) &&
            newEnd?.stop_reason === 'end_turn'
          )
        },
        { timeout: 25000 }
      )
      .toBe(true)

    const restartedPage = await restartIntoSession(d, sessionId)
    await expect(
      restartedPage
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${interruptToken}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    const traceSlice = (await readDaemonTrace(d.dataDir)).slice(traceStart)
    const methods = Array.from(new Set(parseRpcCompleted(traceSlice).map((e) => e.method))).sort()
    console.log(`[main-desktop-cloud] interrupt-and-send rpcs=${methods.join(',')}`)
    expect(findForbiddenRoostFallbackRpcs(traceSlice, sessionId)).toEqual([])
    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-interrupt-and-send')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: queue promote cancels active turn and delivers queued message to ACP', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const { page, sessionId } = await createAndOpenCloudRoostSession(d, {
      behavior: 'queue',
      forceInterrupt: false
    })
    const traceStart = (await readDaemonTrace(d.dataDir)).length
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const viewport = page.locator('[data-conversation-scroll-engine]')

    const holdBarrierB = join(d.tmpRoot, `cloud-int-hold-b-${randomUUID()}`)
    const holdTokenB = `cloud-int-b-${randomUUID()}`
    const promoteToken = `cloud-promote-${randomUUID()}`
    const eventsBeforeB = (await readAcpEvents(d.acpEventLogPath)).length

    await composer.fill(`[MARK:${holdTokenB}] [SCRIPTED:HOLD:${holdBarrierB}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()
    await expect
      .poll(() => existsSync(join(holdBarrierB, 'entered')), { timeout: 30000 })
      .toBe(true)
    await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })

    await composer.fill(`[MARK:${promoteToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()
    const promoteRow = page.locator('[data-message-queue-row]').filter({ hasText: promoteToken })
    await expect(promoteRow).toBeVisible({ timeout: 20000 })

    await promoteRow.getByRole('button', { name: /^(More|更多)$/u }).click()
    await page.getByRole('menuitem', { name: /^(Send now|立即发送)$/u }).click()

    await expect(
      viewport.getByText(`Echo: [MARK:${promoteToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 35000 })
    await expect
      .poll(
        async () => {
          const ev = (await readAcpEvents(d.acpEventLogPath)).slice(eventsBeforeB)
          const oldEnd = ev.find((r) => r.event === 'prompt-end' && r.marker === holdTokenB)
          const newStart = ev.find((r) => r.event === 'prompt-start' && r.marker === promoteToken)
          const newEnd = ev.find((r) => r.event === 'prompt-end' && r.marker === promoteToken)
          const cancelled = ev.some((r) => r.event === 'session-cancel')
          return (
            cancelled &&
            oldEnd?.stop_reason === 'cancelled' &&
            Boolean(newStart) &&
            newEnd?.stop_reason === 'end_turn'
          )
        },
        { timeout: 25000 }
      )
      .toBe(true)

    const restartedPage = await restartIntoSession(d, sessionId)
    await expect(
      restartedPage
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${promoteToken}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    const traceSlice = (await readDaemonTrace(d.dataDir)).slice(traceStart)
    const methods = Array.from(new Set(parseRpcCompleted(traceSlice).map((e) => e.method))).sort()
    console.log(`[main-desktop-cloud] queue-promote rpcs=${methods.join(',')}`)
    expect(findForbiddenRoostFallbackRpcs(traceSlice, sessionId)).toEqual([])
    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-queue-promote')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: steer injects into live held turn without starting a new turn', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const { page, sessionId } = await createAndOpenCloudRoostSession(d, {
      behavior: 'guide',
      forceInterrupt: false
    })
    const traceStart = (await readDaemonTrace(d.dataDir)).length
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const stopButton = page.getByTestId('composer-stop')
    const viewport = page.locator('[data-conversation-scroll-engine]')

    const holdBarrier = join(d.tmpRoot, `cloud-steer-hold-${randomUUID()}`)
    const holdToken = `cloud-steer-hold-${randomUUID()}`
    const steerToken = `cloud-steer-${randomUUID()}`
    const releaseToken = `cloud-steer-rel-${randomUUID()}`
    const eventsBefore = (await readAcpEvents(d.acpEventLogPath)).length

    await composer.fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()
    await expect.poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })

    await composer.fill(`[MARK:${steerToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect
      .poll(
        async () =>
          (await readAcpEvents(d.acpEventLogPath))
            .slice(eventsBefore)
            .some(
              (r) =>
                r.event === 'session-steer' && r.marker === steerToken && r.outcome === 'injected'
            ),
        { timeout: 25000 }
      )
      .toBe(true)
    await expect(
      viewport.getByText(`Steered: [MARK:${steerToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 25000 })
    expect(
      (await readAcpEvents(d.acpEventLogPath))
        .slice(eventsBefore)
        .filter((r) => r.event === 'prompt-start' && r.marker === steerToken)
    ).toHaveLength(0)

    await writeAtomic(join(holdBarrier, 'release'), releaseToken)
    await expect(
      viewport.getByText(`Hold released: ${releaseToken}`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    await expect(stopButton).toBeHidden({ timeout: 20000 })
    expect(
      (await readAcpEvents(d.acpEventLogPath))
        .slice(eventsBefore)
        .filter((r) => r.event === 'prompt-start' && r.marker === steerToken)
    ).toHaveLength(0)

    const traceLines = (await readDaemonTrace(d.dataDir)).slice(traceStart)
    expect(findForbiddenRoostFallbackRpcs(traceLines, sessionId)).toEqual([])
    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-steer')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: image and plain file attachments preserve exact SHA-256 bytes on send and queue', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const { page, sessionId } = await createAndOpenCloudRoostSession(d, { behavior: 'queue' })
    const traceStart = (await readDaemonTrace(d.dataDir)).length
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const stopButton = page.getByTestId('composer-stop')
    const fileInput = page.locator('input[type="file"][multiple]').first()
    const viewport = page.locator('[data-conversation-scroll-engine]')

    // Part A: Direct send with PNG image + plain text file.
    const sendPngBytes = makeSolidPng(0x12, 0x34, 0x56)
    const sendPngSha = sha256Hex(sendPngBytes)
    const sendPngPath = join(d.tmpRoot, 'cloud-send-pixel.png')
    const sendTxtToken = `cloud-send-file-${randomUUID()}`
    const sendTxtBytes = Buffer.from(`synthetic cloud direct file ${sendTxtToken}\n`, 'utf8')
    const sendTxtSha = sha256Hex(sendTxtBytes)
    const sendTxtPath = join(d.tmpRoot, 'cloud-send-note.txt')
    await writeFile(sendPngPath, sendPngBytes)
    await writeFile(sendTxtPath, sendTxtBytes)

    const sendAttMarker = `cloud-att-send-${randomUUID()}`
    await fileInput.setInputFiles([sendPngPath, sendTxtPath])
    await composer.fill(`[MARK:${sendAttMarker}] [SCRIPTED:INSPECT_ATTACHMENTS]`)
    await expect(sendButton).toBeEnabled({ timeout: 20000 })
    await sendButton.click()

    const sendInfo = await readAttachmentJsonFromViewport(page, sendAttMarker)
    expect(sendInfo.images).toBe(1)
    expect(sendInfo.imageDigests[0]).toMatchObject({
      byteLen: sendPngBytes.length,
      sha256: sendPngSha
    })
    expect(sendInfo.fileDigests[0]).toMatchObject({
      name: 'cloud-send-note.txt',
      exists: true,
      byteLen: sendTxtBytes.length,
      sha256: sendTxtSha
    })

    // Part B: Queued send with a distinct PNG image + plain text file.
    const holdBarrier = join(d.tmpRoot, `cloud-att-hold-${randomUUID()}`)
    const holdToken = `cloud-att-hold-${randomUUID()}`
    const releaseToken = `cloud-att-rel-${randomUUID()}`
    await composer.fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()
    await expect.poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 }).toBe(true)
    await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })

    const queuePngBytes = makeSolidPng(0xab, 0xcd, 0xef)
    const queuePngSha = sha256Hex(queuePngBytes)
    const queuePngPath = join(d.tmpRoot, 'cloud-queue-pixel.png')
    const queueTxtToken = `cloud-queue-file-${randomUUID()}`
    const queueTxtBytes = Buffer.from(`synthetic cloud queued file ${queueTxtToken}\n`, 'utf8')
    const queueTxtSha = sha256Hex(queueTxtBytes)
    const queueTxtPath = join(d.tmpRoot, 'cloud-queue-note.txt')
    await writeFile(queuePngPath, queuePngBytes)
    await writeFile(queueTxtPath, queueTxtBytes)

    const queueAttMarker = `cloud-att-queue-${randomUUID()}`
    await fileInput.setInputFiles([queuePngPath, queueTxtPath])
    await composer.fill(`[MARK:${queueAttMarker}] [SCRIPTED:INSPECT_ATTACHMENTS]`)
    await expect(sendButton).toBeEnabled({ timeout: 20000 })
    await sendButton.click()
    await expect(
      page.locator('[data-message-queue-row]').filter({ hasText: queueAttMarker })
    ).toBeVisible({ timeout: 25000 })

    await writeAtomic(join(holdBarrier, 'release'), releaseToken)
    const queueInfo = await readAttachmentJsonFromViewport(page, queueAttMarker)
    expect(queueInfo.images).toBe(1)
    expect(queueInfo.imageDigests[0]).toMatchObject({
      byteLen: queuePngBytes.length,
      sha256: queuePngSha
    })
    expect(queueInfo.fileDigests[0]).toMatchObject({
      name: 'cloud-queue-note.txt',
      exists: true,
      byteLen: queueTxtBytes.length,
      sha256: queueTxtSha
    })
    await expect(stopButton).toBeHidden({ timeout: 25000 })

    const traceLines = (await readDaemonTrace(d.dataDir)).slice(traceStart)
    const methods = Array.from(new Set(parseRpcCompleted(traceLines).map((e) => e.method))).sort()
    console.log(`[main-desktop-cloud] attachments rpcs=${methods.join(',')}`)
    expect(findForbiddenRoostFallbackRpcs(traceLines, sessionId)).toEqual([])
    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-attachments')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: rename, pin, mark unread/read, archive, and restore persist across cold restart', async () => {
  test.setTimeout(180000)
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const { page: initialPage, sessionId } = await createAndOpenCloudRoostSession(d, {
      behavior: 'queue'
    })
    let page = initialPage
    const rowById = (p: Page) => p.locator(`[data-sidebar-session-id="${sessionId}"]`).first()

    // 1. Rename
    const renamedTitle = `Cloud Ops ${randomUUID().slice(0, 8)}`
    await rowById(page).click({ button: 'right' })
    await page
      .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
      .first()
      .click()
    const renameDialog = page.getByRole('dialog').last()
    await expect(renameDialog).toBeVisible({ timeout: 10000 })
    await renameDialog.locator('textarea, input').first().fill(renamedTitle)
    await renameDialog
      .getByRole('button', { name: /^(Save|保存)$/u })
      .first()
      .click()
    await expect(renameDialog).toBeHidden({ timeout: 15000 })
    await expect(rowById(page).getByText(renamedTitle)).toBeVisible({ timeout: 20000 })

    // 2. Pin (project-grouped view renders the pin glyph inside the row; verify via context menu "Unpin Session").
    await rowById(page).click({ button: 'right' })
    await page
      .getByRole('menuitem', { name: /^(Pin Session|置顶会话)$/u })
      .first()
      .click()
    await rowById(page).click({ button: 'right' })
    await expect(
      page.getByRole('menuitem', { name: /^(Unpin Session|取消置顶)$/u }).first()
    ).toBeVisible({ timeout: 20000 })
    await page.keyboard.press('Escape')

    // 3. Mark as unread -> cold restart verifies rename + pin + unread all persisted.
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect(page).toHaveURL(new RegExp(`#/${d.workspaceSlug}/chat`, 'u'), { timeout: 15000 })
    await rowById(page).click({ button: 'right' })
    await page
      .getByRole('menuitem', { name: /^(Mark as unread|标为未读)$/u })
      .first()
      .click()
    await expect(rowById(page).locator('[data-session-row-indicator]')).toHaveCount(1, {
      timeout: 15000
    })

    await closeDesktopApp(d.app!)
    d.app = undefined
    page = await d.launch()
    await waitForRuntimeReady(page)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })
    await expect(rowById(page).getByText(renamedTitle)).toBeVisible({ timeout: 25000 })
    await rowById(page).click({ button: 'right' })
    await expect(
      page.getByRole('menuitem', { name: /^(Unpin Session|取消置顶)$/u }).first()
    ).toBeVisible({ timeout: 20000 })
    await page.keyboard.press('Escape')
    await expect(rowById(page).locator('[data-session-row-indicator]')).toHaveCount(1, {
      timeout: 25000
    })

    // Opening the unread session with a real user click satisfies useWindowReadEngagement
    // and clears unread (marks read).
    await rowById(page).click({ timeout: 20000 })
    await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
      timeout: 30000
    })
    await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
      timeout: 30000
    })
    await page.locator('[data-conversation-scroll-engine]').click({ timeout: 20000 })
    await expect(rowById(page).locator('[data-session-row-indicator]')).toHaveCount(0, {
      timeout: 20000
    })
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)

    // 4. Archive -> cold restart verifies both read and archived persisted.
    await rowById(page).click({ button: 'right', timeout: 20000 })
    await page
      .getByRole('menuitem', { name: /^(Archive Session|归档会话)$/u })
      .first()
      .click({ timeout: 15000 })
    const confirmArchive = page
      .getByRole('dialog')
      .getByRole('button', { name: /^(Archive|归档)$/u })
      .first()
    if (await confirmArchive.isVisible({ timeout: 2000 }).catch(() => false)) {
      await confirmArchive.click({ timeout: 15000 })
    }
    await expect(rowById(page)).toHaveCount(0, { timeout: 20000 })

    await closeDesktopApp(d.app!)
    d.app = undefined
    page = await d.launch()
    await waitForRuntimeReady(page)
    await d.bridge('navigate', `/${d.workspaceSlug}/archive`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })
    await expect(page.getByText(renamedTitle).first()).toBeVisible({ timeout: 25000 })

    // 5. Restore -> cold restart verifies restored + renamed + pinned + read all persisted.
    const archiveRow = page
      .locator('li, tr, [role="listitem"], [data-archive-row], div')
      .filter({ hasText: renamedTitle })
      .filter({ has: page.getByRole('button', { name: /^(Restore session|Restore|恢复)$/u }) })
      .last()
    await archiveRow
      .getByRole('button', { name: /^(Restore session|Restore|恢复)$/u })
      .first()
      .click({ timeout: 15000 })
    await expect(page.getByText(/No archived sessions|暂无归档|没有已归档/u)).toBeVisible({
      timeout: 20000
    })
    await expect(rowById(page).getByText(renamedTitle)).toBeVisible({ timeout: 20000 })

    await closeDesktopApp(d.app!)
    d.app = undefined
    page = await d.launch()
    await waitForRuntimeReady(page)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })
    await expect(rowById(page).getByText(renamedTitle)).toBeVisible({ timeout: 25000 })
    await expect(rowById(page).locator('[data-session-row-indicator]')).toHaveCount(0, {
      timeout: 20000
    })

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-session-ops')
    throw error
  } finally {
    await d.dispose(failed)
  }
})

test('main desktop cloud: relaunch after Electron SIGKILL reclaims orphaned lody-app-server and restores Roost history', async () => {
  test.setTimeout(180000)
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const { page: initialPage, sessionId } = await createAndOpenCloudRoostSession(d, {
      behavior: 'queue'
    })
    const composer = initialPage.locator(COMPOSER_SELECTOR).first()
    const sendButton = initialPage.getByTestId('composer-send')
    const token = `cloud-sigkill-orphan-${randomUUID().slice(0, 8)}`
    await composer.fill(`[MARK:${token}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()
    await expect(
      initialPage
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${token}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    const metaPath = join(d.dataDir, 'run', 'app-server.json')
    const readMetaPid = async (): Promise<number | null> => {
      try {
        const parsed = JSON.parse(await readFile(metaPath, 'utf8')) as { pid?: unknown }
        return typeof parsed.pid === 'number' && parsed.pid > 0 ? parsed.pid : null
      } catch {
        return null
      }
    }
    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }

    const oldServerPid = await readMetaPid()
    expect(oldServerPid).not.toBeNull()
    expect(isAlive(oldServerPid!)).toBe(true)

    // Force-kill Electron main only (simulating crash / SIGKILL) so its detached
    // lody-app-server stays alive as an orphan holding data_dir_lock.
    const app = d.app!
    const child = app.process()
    const exited = new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveExit()
        return
      }
      child.once('exit', () => resolveExit())
    })
    child.kill('SIGKILL')
    await exited
    d.app = undefined

    // Confirm the desktop-spawned lody-app-server is still alive before relaunch.
    expect(isAlive(oldServerPid!)).toBe(true)

    const page2 = await d.launch()
    const status = await d.invoke<{
      active?: boolean
      bridgeReady?: boolean
      ownership?: string
      daemonPid?: number | null
    }>('app.getAppServerBridgeStatus')
    expect(status).toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    const newServerPid = await readMetaPid()
    expect(newServerPid).not.toBeNull()
    expect(newServerPid).not.toBe(oldServerPid)
    expect(isAlive(oldServerPid!)).toBe(false)

    await waitForRuntimeReady(page2)
    await navigateToSession(page2, d, sessionId)
    await expect(
      page2
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${token}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
    expect(d.canonicalBusyErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-cloud-sigkill-orphan')
    throw error
  } finally {
    await d.dispose(failed)
  }
})
