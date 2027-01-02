import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { channel } from 'node:diagnostics_channel'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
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
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_runtime::ts_schedule=debug,lody_runtime::automation_runner=debug'

test.setTimeout(360000)

type SessionFormat = 'roost' | 'loro'

interface AcpEvent {
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
  outcome?: string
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

function nextWholeMinute(minLeadMs: number): number {
  return Math.ceil((Date.now() + minLeadMs) / 60_000) * 60_000
}

async function waitUntilEpoch(targetMs: number): Promise<void> {
  const remaining = targetMs - Date.now()
  if (remaining > 0) {
    await new Promise((r) => setTimeout(r, remaining))
  }
}

async function readAcpEvents(eventLogPath: string): Promise<AcpEvent[]> {
  const raw = await readFile(eventLogPath, 'utf8').catch(() => '')
  const out: AcpEvent[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      out.push(JSON.parse(line) as AcpEvent)
    } catch {
      // Ignore partial line while ACP writes concurrently.
    }
  }
  return out
}

function countMarkerStarts(events: AcpEvent[], marker: string): number {
  return events.filter(
    (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === marker
  ).length
}

async function formatLocalDatetimeInput(page: Page, epochMs: number): Promise<string> {
  return page.evaluate((ms) => {
    const d = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  }, epochMs)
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

async function routePath(page: Page): Promise<string> {
  const url = page.url()
  const hashIndex = url.indexOf('#')
  const hash = hashIndex >= 0 ? url.slice(hashIndex + 1) : ''
  return hash.split('?')[0] || '/'
}

async function waitForRuntimeReady(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const bridge = (
            window as unknown as { __LODY_E2E_BRIDGE__?: { getState: () => unknown } }
          ).__LODY_E2E_BRIDGE__
          return bridge ? bridge.getState() : null
        }),
      { timeout: 45000 }
    )
    .toMatchObject({ runtimeReady: true })
}

async function startSharedSelfhost() {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    // Desktop-managed daemon owns schedules/scheduled messages (fixes in 8e1ab169c2).
    startDaemon: false,
    seedE2ee: false,
    rustBin: rustCliBin,
    scriptedAcpBin
  })
  const {
    convexUrl: url,
    workspaceId,
    workspaceSlug,
    testAccount: { email, password, userId }
  } = server.readyInfo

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

  return {
    server,
    url,
    workspaceId,
    workspaceSlug,
    email,
    password,
    userId,
    acpEventLogPath: server.acpEventLogPath,
    projectDir: server.projectDir,
    async close() {
      requests.unsubscribe(observe)
      await server.close()
    }
  }
}

async function createDesktopClient(ctx: Awaited<ReturnType<typeof startSharedSelfhost>>) {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { createIsolatedE2eeSandbox } = await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
  const box = createIsolatedE2eeSandbox()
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

  const pageErrors: string[] = []
  const reactErrors: string[] = []

  const client = {
    tmpRoot,
    dataDir,
    profileDir,
    consoleLogPath,
    pageErrors,
    reactErrors,
    app: undefined as ElectronApplication | undefined,
    page: undefined as Page | undefined,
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
        LODY_E2E_SELFHOST_URL: ctx.url,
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
      client.app = app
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
        void appendFile(consoleLogPath, `[schedules][${msg.type()}] ${text}\n`)
      })

      const page = await app.firstWindow({ timeout: 60000 })
      client.page = page
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
      await expect
        .poll(() => client.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
        .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
      return page
    },
    async invoke<T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T> {
      const page = client.page!
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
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
      return client.page!.evaluate(
        ({ method, args }) =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
            }
          ).__LODY_E2E_BRIDGE__[method](...args),
        { method, args }
      ) as Promise<T>
    },
    async presetPage(roost: boolean) {
      const page = client.page!
      await page.evaluate((enableRoost) => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', enableRoost ? 'true' : 'false')
        localStorage.setItem('lody-queued-message-behavior', JSON.stringify('queue'))
      }, roost)
      await page.reload()
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    },
    async signInAndOpenWorkspace(roost = true) {
      const page = await client.launch()
      const login = await client.invoke<{ data?: { user?: { id?: string } } }>(
        'auth.signInWithDevEmailPassword',
        { email: ctx.email, password: ctx.password, rememberMe: true }
      )
      expect(login.data?.user?.id).toBe(ctx.userId)
      await client.invoke('auth.setActive', { organizationId: ctx.workspaceId })
      await client.presetPage(roost)
      await waitForRuntimeReady(page)
      await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await expect
        .poll(() => client.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async restartAndOpenWorkspace(roost = true) {
      if (client.app) {
        await closeDesktopApp(client.app)
        client.app = undefined
        client.page = undefined
      }
      const page = await client.launch()
      await client.presetPage(roost)
      await waitForRuntimeReady(page)
      await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await expect
        .poll(() => client.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async configureLocalAgent() {
      const page = client.page!
      await expect.poll(() => client.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
      const project = await client.bridge<{ name: string }>('addLocalProject', ctx.projectDir)
      await client.bridge('seedCustomAgent', {
        name: 'Desktop Scripted ACP',
        command: scriptedAcpBin,
        args: ['--event-log', ctx.acpEventLogPath]
      })
      await selectProject(page, project.name)
      return { projectName: project.name }
    },
    async saveFailureArtifacts(prefix: string) {
      for (const [index, win] of (client.app?.windows() ?? []).entries()) {
        const shotPath = test.info().outputPath(`${prefix}-${index}.png`)
        await win
          .screenshot({ path: shotPath, timeout: 5000 })
          .then(() =>
            test.info().attach(`${prefix}-${index}.png`, {
              path: shotPath,
              contentType: 'image/png'
            })
          )
          .catch(() => undefined)
      }
      if (existsSync(join(dataDir, 'logs'))) {
        await cp(join(dataDir, 'logs'), test.info().outputPath('logs-desktop'), {
          recursive: true
        }).catch(() => undefined)
      }
      if (existsSync(consoleLogPath)) {
        await cp(consoleLogPath, test.info().outputPath('console-desktop.log')).catch(
          () => undefined
        )
      }
    },
    async dispose(failed: boolean) {
      if (client.app) {
        await closeDesktopApp(client.app).catch((closeError) => {
          if (!failed) throw closeError
        })
        client.app = undefined
      }
      try {
        await box.close()
      } catch (closeError) {
        if (!failed) throw closeError
      }
      if (failed) {
        console.log('[main-desktop-cloud-schedules] preserved temp root:', tmpRoot)
      } else {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
  return client
}

async function selectProject(page: Page, projectName: string): Promise<void> {
  const pick = page.getByRole('button', { name: 'Select a project' })
  if (await pick.isVisible().catch(() => false)) {
    await pick.click()
    await page.getByPlaceholder('Search projects').fill(projectName)
    await page.getByText(projectName, { exact: true }).first().click({ timeout: 5000 })
  }
  await expect(page.getByRole('button', { name: projectName, exact: true })).toBeVisible({
    timeout: 15000
  })
}

async function navigateToSession(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  wsSlug: string,
  sessionId: string
): Promise<void> {
  const page = client.page!
  await client.bridge('navigate', `/${wsSlug}/sessions/${sessionId}`)
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 30000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
}

async function createSessionOfFormat(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  ctx: Awaited<ReturnType<typeof startSharedSelfhost>>,
  format: SessionFormat,
  projectName: string
): Promise<string> {
  const page = client.page!
  await client.presetPage(format === 'roost')
  await waitForRuntimeReady(page)
  await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
  await expect
    .poll(() => client.bridge('getState'), { timeout: 45000 })
    .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
  await selectProject(page, projectName)

  const seedToken = `${format}-seed-${randomUUID().slice(0, 8)}`
  await page.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${seedToken}]`)
  await expect(page.getByTestId('composer-send')).toBeEnabled({ timeout: 15000 })
  await page.getByTestId('composer-send').click()

  await expect
    .poll(() => routePath(page), { timeout: 30000 })
    .toMatch(new RegExp(`^/${ctx.workspaceSlug}/sessions/[^/]+$`, 'u'))
  const sessionId = (await routePath(page)).split('/').at(-1)!
  await expect(
    page
      .locator('[data-conversation-scroll-engine]')
      .getByText(`Echo: [MARK:${seedToken}]`, { exact: false })
      .first()
  ).toBeVisible({ timeout: 30000 })
  return sessionId
}

async function renameSession(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  sessionId: string,
  title: string
): Promise<void> {
  const page = client.page!
  const row = page.locator(`[data-sidebar-session-id="${sessionId}"]`).first()
  await expect(row).toBeVisible({ timeout: 20000 })
  await row.click({ button: 'right' })
  await page
    .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
    .first()
    .click()
  const dialog = page.getByRole('dialog').last()
  await dialog.locator('textarea, input').first().fill(title)
  await dialog
    .getByRole('button', { name: /^(Save|保存)$/u })
    .first()
    .click()
  await expect(row.getByText(title)).toBeVisible({ timeout: 15000 })
}

async function createOneTimeSchedule(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  wsSlug: string,
  args: {
    title: string
    prompt: string
    runAtMs: number
    sessionTitle?: string
    projectName?: string
  }
): Promise<void> {
  const page = client.page!
  await waitForRuntimeReady(page)
  await expect
    .poll(
      async () => {
        const st = (await client.bridge('getState')) as { agentConfigs?: unknown[] }
        return Array.isArray(st.agentConfigs) && st.agentConfigs.length > 0
      },
      { timeout: 20000 }
    )
    .toBe(true)
  await client.bridge('navigate', `/${wsSlug}/schedules`)
  const newBtn = page.getByRole('button', { name: /new schedule|create schedule/i }).first()
  await expect(newBtn).toBeVisible({ timeout: 20000 })
  await newBtn.click()

  const dialog = page.getByRole('dialog').last()
  await expect(dialog).toBeVisible({ timeout: 10000 })

  const nameInput = dialog.getByLabel('Name').first()
  await expect(nameInput).toBeVisible({ timeout: 10000 })
  await nameInput.fill(args.title)

  const promptInput = dialog.getByLabel('What should the Agent do?').first()
  await expect(promptInput).toBeVisible({ timeout: 10000 })
  await promptInput.fill(args.prompt)

  // Target the specific roost or loro session when provided.
  if (args.sessionTitle) {
    await dialog
      .getByRole('combobox', { name: /Send to/i })
      .or(dialog.getByLabel(/Send to/i))
      .first()
      .click()
    await page
      .getByRole('option', { name: /An existing chat/i })
      .first()
      .click()
    const chatBtn = dialog.getByRole('button', { name: /Select a chat|Pick a chat|Chat/i }).first()
    if (await chatBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await chatBtn.click()
    } else {
      await dialog
        .locator('button')
        .filter({ hasText: /Choose|Select/i })
        .last()
        .click()
    }
    const option = page
      .locator('[role="option"], [role="menuitem"]')
      .filter({ hasText: args.sessionTitle })
      .first()
    await expect(option).toBeVisible({ timeout: 10000 })
    await option.click()
  } else {
    const machinePlaceholder = dialog.getByRole('button', { name: /^Machine$/i }).first()
    if (await machinePlaceholder.isVisible().catch(() => false)) {
      await expect(machinePlaceholder).toBeHidden({ timeout: 15000 })
    }
    if (args.projectName) {
      const pickProj = dialog.getByRole('button', { name: 'Select a project' }).first()
      if (await pickProj.isVisible().catch(() => false)) {
        await pickProj.click()
        await page.getByPlaceholder('Search projects').fill(args.projectName)
        await page.getByText(args.projectName, { exact: true }).first().click({ timeout: 5000 })
      }
    }
  }

  await dialog
    .getByRole('combobox', { name: 'Repeat' })
    .or(dialog.getByLabel('Repeat'))
    .first()
    .click()
  await page
    .getByRole('option', { name: /^Once$/i })
    .first()
    .click()

  const localValue = await formatLocalDatetimeInput(page, args.runAtMs)
  const runAtInput = dialog.locator('input[type="datetime-local"][aria-label="Run at"]').first()
  await expect(runAtInput).toBeVisible({ timeout: 10000 })
  await runAtInput.fill(localValue)

  await dialog
    .getByRole('button', { name: /^Save schedule$/i })
    .last()
    .click()
  await expect(dialog).toBeHidden({ timeout: 15000 })
  await expect(
    page.locator('[data-schedule-row]').filter({ hasText: args.title }).first()
  ).toBeVisible({ timeout: 15000 })
}

async function scheduleMessageInSession(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  wsSlug: string,
  sessionId: string,
  args: { text: string; runAtMs: number }
): Promise<void> {
  const page = client.page!
  await navigateToSession(client, wsSlug, sessionId)
  await page.locator(COMPOSER_SELECTOR).first().fill(args.text)

  await page
    .getByRole('button', { name: /Add attachment/i })
    .first()
    .click()
  await page
    .getByRole('menuitem', { name: /Schedule send/i })
    .first()
    .click()

  const dialog = page
    .getByRole('dialog')
    .filter({ hasText: /Schedule send/i })
    .last()
  await expect(dialog).toBeVisible({ timeout: 10000 })
  const localValue = await formatLocalDatetimeInput(page, args.runAtMs)
  const dtInput = dialog.locator('input[type="datetime-local"]').first()
  await expect(dtInput).toBeVisible({ timeout: 10000 })
  await dtInput.fill(localValue)
  await dialog.getByRole('button', { name: /^Apply$/i }).click()
  await expect(dialog).toBeHidden({ timeout: 10000 })
  await expect(page.getByText(/Scheduled\s*·/i).first()).toBeVisible({ timeout: 10000 })

  const sendBtn = page.getByTestId('composer-send')
  await expect(sendBtn).toBeEnabled({ timeout: 10000 })
  await sendBtn.click()
  await expect
    .poll(
      () =>
        page
          .locator(COMPOSER_SELECTOR)
          .first()
          .evaluate((el) =>
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
              ? el.value.trim()
              : (el.textContent ?? '').trim()
          ),
      { timeout: 15000 }
    )
    .toBe('')
  await expect(page.getByText(args.text, { exact: false }).first()).toBeVisible({ timeout: 15000 })
}

async function cancelScheduledMessage(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  wsSlug: string,
  marker: string
): Promise<void> {
  const page = client.page!
  await client.bridge('navigate', `/${wsSlug}/schedules`)
  await expect(page).toHaveURL(new RegExp(`#/${wsSlug}/schedules(?:\\?.*)?$`, 'u'), {
    timeout: 15000
  })
  const row = page.locator('[data-schedule-row]').filter({ hasText: marker }).first()
  await expect(row).toBeVisible({ timeout: 15000 })
  await row.getByRole('button').first().click()

  const dialog = page.getByRole('dialog').last()
  await expect(dialog).toBeVisible({ timeout: 10000 })
  const cancelBtn = dialog.getByRole('button', { name: /Cancel scheduled message/i }).first()
  await expect(cancelBtn).toBeVisible({ timeout: 10000 })
  await cancelBtn.click()
  await expect(dialog).toBeHidden({ timeout: 15000 })
  await expect(row).toContainText(/Cancelled|Cancelling/i, { timeout: 15000 })
  await expect(row).toContainText(/Cancelled/i, { timeout: 15000 })
}

test('plain-cloud desktop schedules and scheduled messages (roost & loro): once task, live send, cancel, missed on restart, signed-out guard', async () => {
  const ctx = await startSharedSelfhost()
  const d = await createDesktopClient(ctx)
  let failed = false
  try {
    await d.signInAndOpenWorkspace(true)
    const { projectName } = await d.configureLocalAgent()
    const roostSid = await createSessionOfFormat(d, ctx, 'roost', projectName)
    const roostSoloSid = await createSessionOfFormat(d, ctx, 'roost', projectName)
    const loroSid = await createSessionOfFormat(d, ctx, 'loro', projectName)

    const id = randomUUID().slice(0, 6)
    // Reload directly onto /schedules with an empty renderer cache and verify the
    // Machine picker loads agent configs, enables, and allows creating a schedule.
    await d.bridge('navigate', `/${ctx.workspaceSlug}/schedules`)
    await d.page!.waitForURL((u) => u.href.includes(`/${ctx.workspaceSlug}/schedules`), {
      timeout: 15_000
    })
    await d.page!.reload()
    await d.page!.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, {
      timeout: 30_000
    })
    await waitForRuntimeReady(d.page!)
    const reloadNewBtn = d
      .page!.getByRole('button', { name: /new schedule|create schedule/i })
      .first()
    await expect(reloadNewBtn).toBeVisible({ timeout: 20_000 })
    await reloadNewBtn.click()
    const reloadDialog = d.page!.getByRole('dialog').last()
    await expect(reloadDialog).toBeVisible({ timeout: 10_000 })
    const reloadMachineTrigger = reloadDialog.getByTestId('chat-machine-trigger').first()
    await expect(reloadMachineTrigger).toBeEnabled({ timeout: 20_000 })
    const reloadTitle = `ReloadSched-${id}`
    await reloadDialog.getByLabel('Name').first().fill(reloadTitle)
    await reloadDialog.getByLabel('What should the Agent do?').first().fill(`Reload check ${id}`)
    await reloadDialog
      .getByRole('combobox', { name: 'Repeat' })
      .or(reloadDialog.getByLabel('Repeat'))
      .first()
      .click()
    await d
      .page!.getByRole('option', { name: /^Once$/i })
      .first()
      .click()
    const farFutureMs = nextWholeMinute(60 * 60_000)
    const reloadRunAt = reloadDialog
      .locator('input[type="datetime-local"][aria-label="Run at"]')
      .first()
    await reloadRunAt.fill(await formatLocalDatetimeInput(d.page!, farFutureMs))
    await reloadDialog
      .getByRole('button', { name: /^Save schedule$/i })
      .last()
      .click()
    await expect(reloadDialog).toBeHidden({ timeout: 15_000 })
    await expect(
      d.page!.locator('[data-schedule-row]').filter({ hasText: reloadTitle }).first()
    ).toBeVisible({ timeout: 15_000 })

    const roostSessionTitle = `RoostSched-${id}`
    const roostSoloSessionTitle = `RoostLiveSolo-${id}`
    const loroSessionTitle = `LoroSched-${id}`
    await renameSession(d, roostSid, roostSessionTitle)
    await renameSession(d, roostSoloSid, roostSoloSessionTitle)
    await renameSession(d, loroSid, loroSessionTitle)
    const roostTaskTitle = `OnceRoost-${id}`
    const loroTaskTitle = `OnceLoro-${id}`
    const roostTaskTok = `once-task-roost-${id}`
    const loroTaskTok = `once-task-loro-${id}`
    const roostMsgLiveTok = `msg-live-roost-${id}`
    const roostSoloMsgLiveTok = `msg-live-roost-solo-${id}`
    const loroMsgLiveTok = `msg-live-loro-${id}`
    const roostMsgCancelTok = `msg-cancel-roost-${id}`
    const loroMsgCancelTok = `msg-cancel-loro-${id}`
    const roostMsgMissedTok = `msg-missed-roost-${id}`
    const loroMsgMissedTok = `msg-missed-loro-${id}`
    const roostSignedOutTaskTitle = `OutTaskRoost-${id}`
    const loroSignedOutTaskTitle = `OutTaskLoro-${id}`
    const roostSignedOutTaskTok = `out-task-roost-${id}`
    const loroSignedOutTaskTok = `out-task-loro-${id}`
    const roostSignedOutMsgTok = `out-msg-roost-${id}`
    const loroSignedOutMsgTok = `out-msg-loro-${id}`

    // =========================================================================
    // Window T1: once tasks (roost & loro) + live scheduled messages + cancel
    // =========================================================================
    const t1 = nextWholeMinute(40_000)
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: roostTaskTitle,
      prompt: `[MARK:${roostTaskTok}]`,
      runAtMs: t1,
      sessionTitle: roostSessionTitle,
      projectName
    })
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: loroTaskTitle,
      prompt: `[MARK:${loroTaskTok}]`,
      runAtMs: t1,
      sessionTitle: loroSessionTitle,
      projectName
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostMsgLiveTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSoloSid, {
      text: `[MARK:${roostSoloMsgLiveTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroMsgLiveTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostMsgCancelTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroMsgCancelTok}]`,
      runAtMs: t1
    })
    await cancelScheduledMessage(d, ctx.workspaceSlug, roostMsgCancelTok)
    await cancelScheduledMessage(d, ctx.workspaceSlug, loroMsgCancelTok)
    expect(Date.now()).toBeLessThan(t1)

    // Non-conflicting Roost live scheduled message must deliver on time (not delayed by busy retry).
    await expect
      .poll(
        async () => {
          const evs = await readAcpEvents(ctx.acpEventLogPath)
          return countMarkerStarts(evs, roostSoloMsgLiveTok)
        },
        { timeout: Math.max(45_000, t1 - Date.now() + 45_000), intervals: [500, 1000] }
      )
      .toBe(1)
    console.log(`[schedules] roostSoloLive delivered at t1+${Date.now() - t1}ms`)

    // Same-session, same-minute tasks may hit the 30s SESSION_BUSY retry delay
    // (matching stable's retry convention); wait past the retry cycle and assert
    // both execute exactly once.
    await expect
      .poll(
        async () => {
          const evs = await readAcpEvents(ctx.acpEventLogPath)
          return {
            roostTask: countMarkerStarts(evs, roostTaskTok),
            loroTask: countMarkerStarts(evs, loroTaskTok),
            roostLive: countMarkerStarts(evs, roostMsgLiveTok),
            loroLive: countMarkerStarts(evs, loroMsgLiveTok),
            roostSoloLive: countMarkerStarts(evs, roostSoloMsgLiveTok)
          }
        },
        { timeout: Math.max(95_000, t1 - Date.now() + 95_000), intervals: [500, 1000] }
      )
      .toEqual({ roostTask: 1, loroTask: 1, roostLive: 1, loroLive: 1, roostSoloLive: 1 })
    console.log(`[schedules] all T1 tasks & live messages executed once by t1+${Date.now() - t1}ms`)

    // Verify UI results: tasks show completion/result; live messages disappeared from waiting list;
    // cancelled messages stayed cancelled and never executed.
    await d.bridge('navigate', `/${ctx.workspaceSlug}/schedules`)
    for (const title of [roostTaskTitle, loroTaskTitle]) {
      const row = d.page!.locator('[data-schedule-row]').filter({ hasText: title }).first()
      await expect(row).toBeVisible({ timeout: 15000 })
      await expect(row).not.toContainText(/Runs /i, { timeout: 20000 })
    }
    for (const tok of [roostMsgLiveTok, roostSoloMsgLiveTok, loroMsgLiveTok]) {
      await expect(
        d
          .page!.locator('[data-schedule-row]')
          .filter({ hasText: tok })
          .filter({ hasText: /Waiting to send|Sends /i })
      ).toHaveCount(0, { timeout: 20000 })
    }
    for (const tok of [roostMsgCancelTok, loroMsgCancelTok]) {
      await expect(
        d.page!.locator('[data-schedule-row]').filter({ hasText: tok }).first()
      ).toContainText(/Cancelled/i, { timeout: 15000 })
    }

    await navigateToSession(d, ctx.workspaceSlug, roostSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostTaskTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostMsgLiveTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await navigateToSession(d, ctx.workspaceSlug, roostSoloSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostSoloMsgLiveTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await navigateToSession(d, ctx.workspaceSlug, loroSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${loroTaskTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${loroMsgLiveTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })

    // =========================================================================
    // Window T2: missed scheduled messages while app is closed + no dup on restart
    // =========================================================================
    const t2 = nextWholeMinute(25_000)
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostMsgMissedTok}]`,
      runAtMs: t2
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroMsgMissedTok}]`,
      runAtMs: t2
    })
    expect(Date.now()).toBeLessThan(t2)

    await closeDesktopApp(d.app!)
    d.app = undefined
    d.page = undefined

    await waitUntilEpoch(t2 + 3_000)
    await d.restartAndOpenWorkspace(true)

    await expect
      .poll(
        async () => {
          const evs = await readAcpEvents(ctx.acpEventLogPath)
          return {
            roostTask: countMarkerStarts(evs, roostTaskTok),
            loroTask: countMarkerStarts(evs, loroTaskTok),
            roostLive: countMarkerStarts(evs, roostMsgLiveTok),
            roostSoloLive: countMarkerStarts(evs, roostSoloMsgLiveTok),
            loroLive: countMarkerStarts(evs, loroMsgLiveTok),
            roostCancel: countMarkerStarts(evs, roostMsgCancelTok),
            loroCancel: countMarkerStarts(evs, loroMsgCancelTok),
            roostMissed: countMarkerStarts(evs, roostMsgMissedTok),
            loroMissed: countMarkerStarts(evs, loroMsgMissedTok)
          }
        },
        { timeout: 45_000, intervals: [500, 1000] }
      )
      .toEqual({
        roostTask: 1,
        loroTask: 1,
        roostLive: 1,
        roostSoloLive: 1,
        loroLive: 1,
        roostCancel: 0,
        loroCancel: 0,
        roostMissed: 1,
        loroMissed: 1
      })

    await navigateToSession(d, ctx.workspaceSlug, roostSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostMsgMissedTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 25000 })
    await navigateToSession(d, ctx.workspaceSlug, loroSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${loroMsgMissedTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 25000 })

    // =========================================================================
    // Window T3: signed-out due tasks and scheduled messages must NOT execute
    // =========================================================================
    const t3 = nextWholeMinute(30_000)
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: roostSignedOutTaskTitle,
      prompt: `[MARK:${roostSignedOutTaskTok}]`,
      runAtMs: t3,
      sessionTitle: roostSessionTitle,
      projectName
    })
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: loroSignedOutTaskTitle,
      prompt: `[MARK:${loroSignedOutTaskTok}]`,
      runAtMs: t3,
      sessionTitle: loroSessionTitle,
      projectName
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostSignedOutMsgTok}]`,
      runAtMs: t3
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroSignedOutMsgTok}]`,
      runAtMs: t3
    })
    expect(Date.now()).toBeLessThan(t3)

    await d.invoke('auth.signOut')
    await waitUntilEpoch(t3 + 8_000)

    const finalEvs = await readAcpEvents(ctx.acpEventLogPath)
    expect({
      roostOutTask: countMarkerStarts(finalEvs, roostSignedOutTaskTok),
      loroOutTask: countMarkerStarts(finalEvs, loroSignedOutTaskTok),
      roostOutMsg: countMarkerStarts(finalEvs, roostSignedOutMsgTok),
      loroOutMsg: countMarkerStarts(finalEvs, loroSignedOutMsgTok),
      roostTask: countMarkerStarts(finalEvs, roostTaskTok),
      loroTask: countMarkerStarts(finalEvs, loroTaskTok),
      roostLive: countMarkerStarts(finalEvs, roostMsgLiveTok),
      roostSoloLive: countMarkerStarts(finalEvs, roostSoloMsgLiveTok),
      loroLive: countMarkerStarts(finalEvs, loroMsgLiveTok),
      roostCancel: countMarkerStarts(finalEvs, roostMsgCancelTok),
      loroCancel: countMarkerStarts(finalEvs, loroMsgCancelTok),
      roostMissed: countMarkerStarts(finalEvs, roostMsgMissedTok),
      loroMissed: countMarkerStarts(finalEvs, loroMsgMissedTok)
    }).toEqual({
      roostOutTask: 0,
      loroOutTask: 0,
      roostOutMsg: 0,
      loroOutMsg: 0,
      roostTask: 1,
      loroTask: 1,
      roostLive: 1,
      roostSoloLive: 1,
      loroLive: 1,
      roostCancel: 0,
      loroCancel: 0,
      roostMissed: 1,
      loroMissed: 1
    })

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-schedules')
    throw error
  } finally {
    await d.dispose(failed)
    await ctx.close()
  }
})
