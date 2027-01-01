import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, rm, writeFile } from 'node:fs/promises'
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
const VISIBLE_COMPOSER_SELECTOR = '#chat-prompt:visible, [data-keyboard-nav="composer"]:visible'
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_client::desktop_workspace=debug'

test.setTimeout(360000)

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

async function sendAndWaitEcho(p: Page, marker: string) {
  const composer = p.locator(VISIBLE_COMPOSER_SELECTOR).first()
  const sendBtn = p.locator('[data-testid="composer-send"]:visible').first()
  await composer.fill(`[MARK:${marker}]`)
  await expect(sendBtn).toBeEnabled({ timeout: 15000 })
  await sendBtn.click()
  const viewport = p.locator('[data-conversation-scroll-engine]:visible').first()
  await expect(viewport.getByText(`Echo: [MARK:${marker}]`, { exact: false }).first()).toBeVisible({
    timeout: 30000
  })
}

async function searchPaletteForGroup(
  page: Page,
  query: string,
  sessionId: string,
  timeoutMs = 15000
) {
  const paletteInput = page.locator('[role="dialog"] input, input[placeholder*="Search"]').first()
  if (!(await paletteInput.isVisible().catch(() => false))) {
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeVisible({ timeout: 15000 })
    const searchBtn = page.getByRole('button', { name: /^Search$/i }).first()
    if (await searchBtn.isVisible().catch(() => false)) {
      await searchBtn.click()
    } else {
      await page.keyboard.press('Control+k')
    }
    if (!(await paletteInput.isVisible({ timeout: 3000 }).catch(() => false))) {
      await page.keyboard.press('Control+k')
    }
  }
  await expect(paletteInput).toBeVisible({ timeout: 10000 })
  await paletteInput.fill(query)
  const coverage = page.getByTestId('conversation-search-coverage')
  const group = page.getByTestId(`conversation-search-group-${sessionId}`)
  try {
    await expect(group).toBeVisible({ timeout: timeoutMs })
  } catch (err) {
    const covText = await coverage.textContent().catch(() => '<none>')
    const dialogText = await page
      .locator('[role="dialog"], [cmdk-root]')
      .first()
      .textContent()
      .catch(() => '<none>')
    throw new Error(
      `Expected search group ${sessionId} for query ${query}. coverage=${JSON.stringify(covText)} dialog=${JSON.stringify(dialogText?.slice(0, 300))}`,
      { cause: err }
    )
  }
  return group
}

async function createSearchFixture() {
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
  box.own(async () => {
    requests.unsubscribe(observe)
  })

  const pageErrors: string[] = []
  let app: ElectronApplication | undefined
  let page: Page | undefined

  const fixture = {
    server,
    tmpRoot,
    dataDir,
    workspaceId,
    workspaceSlug,
    pageErrors,
    roostDbPath: join(
      dataDir,
      'native-repo',
      'v1',
      'roost-search',
      `${Buffer.from(workspaceId).toString('hex')}.db`
    ),
    async launch(): Promise<Page> {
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
        void appendFile(consoleLogPath, `[${msg.type()}] ${msg.text()}\n`)
      })

      page = await app.firstWindow({ timeout: 60000 })
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
      await expect
        .poll(() => fixture.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
        .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
      return page
    },
    async closeApp() {
      if (app) {
        await closeDesktopApp(app).catch(() => undefined)
        app = undefined
        page = undefined
      }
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
    async signInAndPickProject() {
      const p = await fixture.launch()
      await fixture.invoke('auth.signInWithDevEmailPassword', {
        email,
        password,
        rememberMe: true
      })
      await fixture.invoke('auth.setActive', { organizationId: workspaceId })
      await p.evaluate(() => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', 'false')
      })
      await p.reload()
      await waitForRuntimeReady(p)
      await fixture.bridge('navigate', `/${workspaceSlug}/chat`)
      await expect
        .poll(() => fixture.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId, runtimeReady: true })
      await expect.poll(() => fixture.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
      const project = await fixture.bridge<{ name: string }>('addLocalProject', server.projectDir)
      await fixture.bridge('seedCustomAgent', {
        name: 'Desktop Scripted ACP',
        command: scriptedAcpBin,
        args: ['--behave', 'next-options', '--event-log', server.acpEventLogPath]
      })
      const pick = p.getByRole('button', { name: 'Select a project' })
      if (await pick.isVisible().catch(() => false)) {
        await pick.click()
        await p.getByPlaceholder('Search projects').fill(project.name)
        await p.getByText(project.name, { exact: true }).first().click({ timeout: 5000 })
      }
      await expect(p.getByRole('button', { name: project.name, exact: true })).toBeVisible({
        timeout: 15000
      })
      await expect(p.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return p
    },
    async signOutAndSignBackIn(p: Page) {
      await fixture.invoke('auth.signOut')
      await expect
        .poll(() => fixture.invoke<{ phase?: string }>('auth.getLoginState'), { timeout: 20000 })
        .toMatchObject({ phase: expect.not.stringMatching(/^authenticated$/) })
      await expect.poll(() => existsSync(fixture.roostDbPath), { timeout: 10000 }).toBe(false)
      await expect
        .poll(() => existsSync(`${fixture.roostDbPath}-wal`), { timeout: 5000 })
        .toBe(false)
      await expect
        .poll(() => existsSync(`${fixture.roostDbPath}-shm`), { timeout: 5000 })
        .toBe(false)

      await fixture.invoke('auth.signInWithDevEmailPassword', {
        email,
        password,
        rememberMe: true
      })
      await fixture.invoke('auth.setActive', { organizationId: workspaceId })
      await p.evaluate(() => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', 'true')
      })
      await p.reload()
      await waitForRuntimeReady(p)
      await fixture.bridge('navigate', `/${workspaceSlug}/chat`)
      await expect
        .poll(() => fixture.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId, runtimeReady: true })
    },
    async saveFailureArtifacts(prefix: string) {
      for (const [index, win] of (app?.windows() ?? []).entries()) {
        await win
          .screenshot({ path: test.info().outputPath(`${prefix}-${index}.png`), timeout: 5000 })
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
      await fixture.closeApp()
      await box.close().catch(() => undefined)
      if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
  return fixture
}

test('roost and legacy loro content search merges in command palette, updates live, survives restart, and clears on disable', async () => {
  const d = await createSearchFixture()
  let failed = false
  try {
    const page = await d.signInAndPickProject()

    // 1. Create a legacy `loro` session with distinctive body text.
    const loroToken = `LOROBODY_${randomUUID().slice(0, 8)}`
    await sendAndWaitEcho(page, loroToken)
    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const loroSessionId = routePath(page).split('/').at(-1)!

    // 2. Switch to Roost mode and create a Roost session with distinctive body text.
    await page.evaluate(() => {
      localStorage.setItem('lody-roost-history-enabled', 'true')
    })
    await page.reload()
    await waitForRuntimeReady(page)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })

    const roostToken = `ROOSTBODY_${randomUUID().slice(0, 8)}`
    await sendAndWaitEcho(page, roostToken)
    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const roostSessionId = routePath(page).split('/').at(-1)!
    expect(roostSessionId).not.toBe(loroSessionId)

    // 3. CommandPalette finds Roost body content (background index builds & populates DB).
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    const roostGroup = await searchPaletteForGroup(page, roostToken, roostSessionId, 20000)
    expect(existsSync(d.roostDbPath)).toBe(true)
    await roostGroup.locator('[cmdk-item]').first().click()
    await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${roostSessionId}(?:\\?.*)?$`, 'u'), {
      timeout: 20000
    })
    await expect(
      page
        .locator('[data-conversation-scroll-engine]:visible')
        .first()
        .getByText(roostToken, {
          exact: false
        })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await page.keyboard.press('Escape')

    // 4. CommandPalette finds legacy `loro` body content and opens it.
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    const loroGroup = await searchPaletteForGroup(page, loroToken, loroSessionId, 20000)
    await loroGroup.locator('[cmdk-item]').first().click()
    await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${loroSessionId}(?:\\?.*)?$`, 'u'), {
      timeout: 20000
    })
    await expect(
      page
        .locator('[data-conversation-scroll-engine]:visible')
        .first()
        .getByText(loroToken, {
          exact: false
        })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await page.keyboard.press('Escape')

    // 5. Sending a new message in Roost session becomes searchable within seconds.
    await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${roostSessionId}`)
    await expect(page.locator(VISIBLE_COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
    const liveToken = `ROOSTLIVE_${randomUUID().slice(0, 8)}`
    await sendAndWaitEcho(page, liveToken)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await searchPaletteForGroup(page, liveToken, roostSessionId, 12000)
    await page.keyboard.press('Escape')

    // 6. Cold restart keeps indexed Roost content searchable.
    await d.closeApp()
    const page2 = await d.launch()
    await waitForRuntimeReady(page2)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await searchPaletteForGroup(page2, roostToken, roostSessionId, 20000)
    await page2.keyboard.press('Escape')

    // 7. Sign out removes local Roost index files; signing back in rebuilds and searches again.
    await d.signOutAndSignBackIn(page2)
    await searchPaletteForGroup(page2, roostToken, roostSessionId, 25000)
    expect(existsSync(d.roostDbPath)).toBe(true)
    await page2.keyboard.press('Escape')

    // 8. Turning off Conversation Content Search deletes the local Roost index file.
    await d.bridge('navigate', `/${d.workspaceSlug}/settings/preferences`)
    const toggle = page2.locator('#conversation-search-toggle')
    await expect(toggle).toBeVisible({ timeout: 15000 })
    await expect(toggle).toBeChecked({ timeout: 10000 })
    await toggle.click()
    await expect(toggle).not.toBeChecked({ timeout: 10000 })
    await expect.poll(() => existsSync(d.roostDbPath), { timeout: 10000 }).toBe(false)
    await expect.poll(() => existsSync(`${d.roostDbPath}-wal`), { timeout: 5000 }).toBe(false)
    await expect.poll(() => existsSync(`${d.roostDbPath}-shm`), { timeout: 5000 }).toBe(false)
    expect(d.pageErrors).toEqual([])
  } catch (err) {
    failed = true
    await d.saveFailureArtifacts('roost-search-failure')
    throw err
  } finally {
    await d.dispose(failed)
  }
})
