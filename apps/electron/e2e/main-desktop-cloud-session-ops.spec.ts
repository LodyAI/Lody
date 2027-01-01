import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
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
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

test.setTimeout(240000)

interface TraceRecord {
  target?: unknown
  message?: unknown
  method?: unknown
  error_code?: unknown
  code?: unknown
  query?: { kind?: unknown }
  fields?: Record<string, unknown>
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

async function readDaemonTrace(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const contents = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
  return contents.join('').split('\n').filter(Boolean)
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

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

interface CloudDesktopFixture {
  readonly tmpRoot: string
  readonly dataDir: string
  readonly consoleLogPath: string
  readonly acpEventLogPath: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly pageErrors: string[]
  readonly consoleLines: string[]
  app?: ElectronApplication
  page?: Page
  launch(): Promise<Page>
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(options?: { roost?: boolean }): Promise<void>
  configure(): Promise<{ projectName: string }>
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
    consoleLogPath,
    acpEventLogPath: server.acpEventLogPath,
    workspaceId,
    workspaceSlug,
    pageErrors: [],
    consoleLines: [],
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
        const line = `[${msg.type()}] ${msg.text()}`
        fixture.consoleLines.push(line)
        void appendFile(consoleLogPath, `${line}\n`)
      })

      const page = await app.firstWindow({ timeout: 60000 })
      fixture.page = page
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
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
    async configure() {
      const page = fixture.page!
      await expect.poll(() => fixture.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
      const project = await fixture.bridge<{ name: string }>('addLocalProject', server.projectDir)
      await fixture.bridge('seedCustomAgent', {
        name: 'Desktop Scripted ACP',
        command: scriptedAcpBin,
        args: ['--behave', 'next-options', '--event-log', server.acpEventLogPath]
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
      await fixture.invoke('auth.signInWithDevEmailPassword', {
        email,
        password,
        rememberMe: true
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
        await win.screenshot({ path: shotPath, timeout: 5000 }).catch(() => undefined)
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
        await closeDesktopApp(fixture.app).catch(() => undefined)
        fixture.app = undefined
      }
      await box.close().catch(() => undefined)
      if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      } else if (failed) {
        console.log('[main-desktop-cloud-session-ops] preserved temp root:', tmpRoot)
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

test('main desktop cloud session ops: startup health, model switch, draft restart, search, new tab, and delete', async () => {
  const d = await createPlaintextCloudDesktop()
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: true })
    const { projectName } = await d.configure()

    // 1. Startup console & view/watch audit (Items 1, 2, 3).
    await page.waitForTimeout(2000)
    const startupConsole = d.consoleLines.join('\n')
    const interestingConsole = d.consoleLines.filter((l) =>
      /invalid_payload|sharing review|reading 'conflict'|view\/watch|cloudMachines|inbox\.listMine|unsupported/i.test(
        l
      )
    )
    console.log('[session-ops] interesting console lines:', JSON.stringify(interestingConsole))
    expect(startupConsole).not.toContain('Failed to reconcile sharing review')
    expect(startupConsole).not.toContain("reading 'conflict'")
    expect(startupConsole).not.toContain('convex.cloudMachines.listReadyForWorkspace')
    expect(startupConsole).not.toContain('convex.inbox.listMine')

    const startupTrace = parseTraceRecords(await readDaemonTrace(d.dataDir))
    const watchCounts: Record<string, number> = {}
    const watchErrors: Record<string, number> = {}
    const allRpcCounts: Record<string, number> = {}
    for (const rec of startupTrace) {
      const fields = rec.fields ?? {}
      const method =
        typeof rec.method === 'string'
          ? rec.method
          : typeof fields.method === 'string'
            ? fields.method
            : ''
      if (
        (rec.message === 'rpc completed' ||
          rec.message === 'slow rpc completed' ||
          rec.message === 'rpc failed') &&
        method
      ) {
        const rpcKey = `${method}:${rec.message === 'rpc failed' ? 'err' : 'ok'}`
        allRpcCounts[rpcKey] = (allRpcCounts[rpcKey] ?? 0) + 1
      }
      if (
        (rec.message === 'rpc completed' ||
          rec.message === 'slow rpc completed' ||
          rec.message === 'rpc failed') &&
        method === 'view/watch'
      ) {
        const statusKey =
          rec.message === 'rpc failed'
            ? `err:${String(fields.error_code ?? rec.error_code ?? 'unknown')}`
            : 'ok'
        watchCounts[statusKey] = (watchCounts[statusKey] ?? 0) + 1
        if (rec.message === 'rpc failed') {
          const summary = String(fields.error ?? fields.error_class ?? 'unknown')
          watchErrors[summary] = (watchErrors[summary] ?? 0) + 1
        }
      }
    }
    console.log('[session-ops] startup all RPC counts:', JSON.stringify(allRpcCounts))
    console.log('[session-ops] startup view/watch counts:', JSON.stringify(watchCounts))
    console.log('[session-ops] startup view/watch errors:', JSON.stringify(watchErrors))
    const totalStartupWatches = Object.values(watchCounts).reduce((a, b) => a + b, 0)
    expect(totalStartupWatches).toBeLessThan(30)
    expect(watchCounts['err:-32005'] ?? 0).toBeLessThanOrEqual(5)

    // 2. Create a Roost session and wait for first reply.
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const firstToken = `ops-first-${randomUUID().slice(0, 8)}`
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

    // 3. Switch model (Scripted Standard -> Scripted Quick) and config option (Normal -> Brief)
    // inside the desktop run-configuration menu (`[data-testid="run-config-trigger"]`).
    const runConfigTrigger = page.getByTestId('run-config-trigger')
    await expect(runConfigTrigger).toBeVisible({ timeout: 10000 })
    await runConfigTrigger.click()
    const runConfigMenu = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .first()
    await expect(runConfigMenu).toBeVisible({ timeout: 8000 })
    const menuContent = await runConfigMenu
      .textContent({ timeout: 5000 })
      .catch(() => '(no menu text)')
    console.log('[session-ops] run-config menu text:', JSON.stringify(menuContent))

    const standardItem = runConfigMenu.getByText('Scripted Standard', { exact: false }).first()
    await expect(standardItem).toBeVisible({ timeout: 8000 })
    await standardItem.click()
    const quickOption = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .getByText('Scripted Quick', { exact: true })
      .first()
    await expect(quickOption).toBeVisible({ timeout: 8000 })
    await quickOption.click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    console.log('[session-ops] model switched: Scripted Standard -> Scripted Quick')
    await runConfigTrigger.click()
    await expect(runConfigMenu).toBeVisible({ timeout: 8000 })
    const normalItem = runConfigMenu.getByText('Normal', { exact: true }).first()
    await expect(normalItem).toBeVisible({ timeout: 8000 })
    await normalItem.hover()
    await normalItem.click()
    const briefOption = page
      .getByRole('menuitemradio', { name: 'Brief' })
      .or(
        page
          .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
          .getByText('Brief', { exact: true })
      )
      .first()
    await expect(briefOption).toBeVisible({ timeout: 8000 })
    await briefOption.click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await runConfigTrigger.click()
    await expect(
      page.locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]').first()
    ).toContainText('Brief', { timeout: 5000 })
    console.log('[session-ops] config option switched and persisted: Normal -> Brief')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    // 4. Draft persistence across cold restart.
    const draftText = `persist-draft-${randomUUID().slice(0, 8)}`
    await composer.fill(draftText)
    await page.waitForTimeout(800)

    await closeDesktopApp(d.app!)
    d.app = undefined

    const page2 = await d.launch()
    await page2.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await navigateToSession(page2, d, roostSessionId)
    const composer2 = page2.locator(COMPOSER_SELECTOR).first()
    const draftValueAfterRestart = await composer2.inputValue().catch(() => composer2.textContent())
    console.log('[session-ops] draft after restart:', JSON.stringify(draftValueAfterRestart))
    expect(draftValueAfterRestart ?? '').toContain(draftText)
    await composer2.fill('')

    // 5. Search (CommandPalette) finds the Roost session by title.
    await page2.keyboard.press('Control+k')
    const paletteInput = page2
      .locator('[role="dialog"] input, input[placeholder*="Search"]')
      .first()
    await expect(paletteInput).toBeVisible({ timeout: 10000 })
    await paletteInput.fill('Synthetic Session Title')
    await expect(
      page2
        .locator('[role="dialog"], [cmdk-root]')
        .getByText('Synthetic Session Title', { exact: false })
        .first()
    ).toBeVisible({ timeout: 10000 })
    await page2.keyboard.press('Escape')

    // 6. New tab inside the Roost session.
    const newTabBtn = page2.getByRole('button', { name: 'New Tab', exact: true }).first()
    await expect(newTabBtn).toBeVisible({ timeout: 10000 })
    const tabCountBefore = await page2.locator('[role="tab"]').count()
    await newTabBtn.click()
    await expect
      .poll(() => page2.locator('[role="tab"]').count(), { timeout: 10000 })
      .toBeGreaterThan(tabCountBefore)
    const tabCountAfter = await page2.locator('[role="tab"]').count()
    console.log('[session-ops] new tab created:', tabCountBefore, '->', tabCountAfter)

    // 6b. Check Fork / sub-session menu availability on the Roost session.
    await page2.locator('[role="tab"]').first().click()
    const forkBtn = page2.getByRole('button', { name: 'Fork session', exact: true }).first()
    const forkVisible = await forkBtn.isVisible().catch(() => false)
    console.log('[session-ops] fork session button visible:', forkVisible)
    if (forkVisible) {
      await forkBtn.click()
      const forkMenuText = await page2
        .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
        .first()
        .textContent({ timeout: 5000 })
        .catch(() => '(no fork menu)')
      console.log('[session-ops] fork menu text:', JSON.stringify(forkMenuText))
      await page2.keyboard.press('Escape')
    }

    // 7. Archive via sidebar context menu and Delete permanently in Archive view.
    const projectGroup = page2
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    const sessionRow = projectGroup.getByText('Synthetic Session Title', { exact: false }).first()
    await expect(sessionRow).toBeVisible({ timeout: 20000 })
    await sessionRow.click({ button: 'right' })
    const archiveMenuItem = page2.getByRole('menuitem', { name: /Archive/i }).first()
    await expect(archiveMenuItem).toBeVisible({ timeout: 5000 })
    await archiveMenuItem.click()
    await expect(sessionRow).toHaveCount(0, { timeout: 15000 })

    await d.bridge('navigate', `/${d.workspaceSlug}/archive`)
    const archivedRow = page2.getByText('Synthetic Session Title', { exact: false }).first()
    await expect(archivedRow).toBeVisible({ timeout: 15000 })
    const deleteBtn = page2.locator('button[aria-label="Delete permanently"]').first()
    await expect(deleteBtn).toBeVisible({ timeout: 10000 })
    await deleteBtn.click()
    const confirmDelete = page2.getByRole('button', { name: /Delete/i }).last()
    if (await confirmDelete.isVisible().catch(() => false)) {
      await confirmDelete.click()
    }
    await expect(page2.getByText('Synthetic Session Title', { exact: false })).toHaveCount(0, {
      timeout: 15000
    })

    // Final check: zero uncaught errors & zero target warnings.
    expect(d.pageErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('session-ops-failure')
    throw error
  } finally {
    await d.dispose(failed)
  }
})
