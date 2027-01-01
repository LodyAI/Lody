import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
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
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

test.setTimeout(360000)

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

async function readComposerText(page: Page): Promise<string> {
  const composer = page.locator(COMPOSER_SELECTOR).first()
  return composer
    .inputValue()
    .catch(async () => (await composer.textContent().catch(() => '')) ?? '')
}

async function createFlowFixture() {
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

  const pageErrors: string[] = []
  const consoleLines: string[] = []
  let app: ElectronApplication | undefined
  let page: Page | undefined

  const fixture = {
    server,
    tmpRoot,
    dataDir,
    acpEventLogPath: server.acpEventLogPath,
    workspaceId,
    workspaceSlug,
    userId,
    pageErrors,
    consoleLines,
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
        const line = `[${msg.type()}] ${msg.text()}`
        consoleLines.push(line)
        void appendFile(consoleLogPath, `${line}\n`)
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
    async signInAndConfigure(roost: boolean) {
      const p = await fixture.launch()
      await fixture.invoke('auth.signInWithDevEmailPassword', {
        email,
        password,
        rememberMe: true
      })
      await fixture.invoke('auth.setActive', { organizationId: workspaceId })
      await p.evaluate((enableRoost) => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', enableRoost ? 'true' : 'false')
      }, roost)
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
      return { page: p, projectName: project.name }
    },
    async navigateToSession(targetPage: Page, sessionId: string) {
      await fixture.bridge('navigate', `/${workspaceSlug}/sessions/${sessionId}`)
      await expect(targetPage).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
        timeout: 30000
      })
      const streamLocator = targetPage.locator(`[data-window-session-stream-ready="${sessionId}"]`)
      if (!(await streamLocator.isVisible().catch(() => false))) {
        const firstTab = targetPage.locator('[role="tab"]').first()
        if (await firstTab.isVisible().catch(() => false)) {
          await firstTab.click()
        }
      }
      await expect(streamLocator).toBeVisible({ timeout: 30000 })
      await expect(targetPage.locator(VISIBLE_COMPOSER_SELECTOR).first()).toBeEditable({
        timeout: 20000
      })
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
      } else if (failed) {
        console.log('[session-flows] preserved temp root:', tmpRoot)
      }
    }
  }
  return fixture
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

async function runSessionFlowsSuite(mode: 'roost' | 'loro') {
  const isRoost = mode === 'roost'
  const tag = `[flows:${mode}]`
  const d = await createFlowFixture()
  let failed = false
  try {
    const { page, projectName } = await d.signInAndConfigure(isRoost)

    // ------------------------------------------------------------------
    // 1. Model switching (next turn uses new model + survives restart)
    // ------------------------------------------------------------------
    const m1 = `${mode}-m1-${randomUUID().slice(0, 6)}`
    await sendAndWaitEcho(page, m1)
    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const sessionId = routePath(page).split('/').at(-1)!
    console.log(tag, 'created session:', sessionId)

    const initialPromptEv = (await readAcpEvents(d.acpEventLogPath)).find(
      (ev) => ev.event === 'prompt-start' && ev.marker === m1
    )
    console.log(tag, 'initial model outcome:', initialPromptEv?.outcome)

    const runConfigTrigger = page.getByTestId('run-config-trigger')
    await expect(runConfigTrigger).toBeVisible({ timeout: 10000 })
    await runConfigTrigger.click()
    const runConfigMenu = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .first()
    await expect(runConfigMenu).toBeVisible({ timeout: 8000 })
    console.log(tag, 'run-config menu text:', JSON.stringify(await runConfigMenu.textContent()))
    const standardRow = runConfigMenu.getByText('Scripted Standard', { exact: false }).first()
    await expect(standardRow).toBeVisible({ timeout: 8000 })
    await standardRow.click()
    const quickOpt = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .getByText('Scripted Quick', { exact: true })
      .first()
    await expect(quickOpt).toBeVisible({ timeout: 8000 })
    await quickOpt.click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    const m2 = `${mode}-m2-${randomUUID().slice(0, 6)}`
    await sendAndWaitEcho(page, m2)
    const afterSwitchEv = (await readAcpEvents(d.acpEventLogPath)).find(
      (ev) => ev.event === 'prompt-start' && ev.marker === m2
    )
    console.log(tag, 'model after switch:', afterSwitchEv?.outcome)

    // Also send a distinctive early message token for Item 4 search checks later.
    const earlySearchToken = `EARLYSEARCH_${mode}_${randomUUID().slice(0, 8)}`
    await sendAndWaitEcho(page, earlySearchToken)

    // Cold restart & confirm model persisted in UI and ACP next turn.
    await d.closeApp()
    const page2 = await d.launch()
    await waitForRuntimeReady(page2)
    await d.navigateToSession(page2, sessionId)

    const runConfigTrigger2 = page2.getByTestId('run-config-trigger')
    await expect(runConfigTrigger2).toBeVisible({ timeout: 10000 })
    await runConfigTrigger2.click()
    const menuAfterRestart =
      (await page2
        .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
        .first()
        .textContent({ timeout: 5000 })
        .catch(() => '')) ?? ''
    console.log(tag, 'model menu after restart:', JSON.stringify(menuAfterRestart))
    await page2.keyboard.press('Escape')
    await page2.keyboard.press('Escape')

    const m3 = `${mode}-m3-${randomUUID().slice(0, 6)}`
    await sendAndWaitEcho(page2, m3)
    const afterRestartEv = (await readAcpEvents(d.acpEventLogPath)).find(
      (ev) => ev.event === 'prompt-start' && ev.marker === m3
    )
    console.log(tag, 'model after restart:', afterRestartEv?.outcome)

    // ------------------------------------------------------------------
    // 1b. Fork session (continues conversing with preserved history)
    // ------------------------------------------------------------------
    let forkBtn = page2.getByRole('button', { name: 'Fork session', exact: true }).first()
    let forkBtnVisible = await forkBtn.isVisible().catch(() => false)
    if (!forkBtnVisible) {
      const moreBtn = page2.locator('button[aria-label="More options"], button[aria-haspopup="menu"]').filter({ has: page2.locator('svg') }).first()
      if (await moreBtn.isVisible().catch(() => false)) {
        await moreBtn.click()
        const menuFork = page2.getByRole('menuitem', { name: /Fork/i }).first()
        if (await menuFork.isVisible({ timeout: 2000 }).catch(() => false)) {
          forkBtn = menuFork
          forkBtnVisible = true
        } else {
          await page2.keyboard.press('Escape')
        }
      }
    }
    let forkedSessionId: string | null = null
    let forkHistoryVisible = false
    let forkReplyOk = false
    let forkAcpSeen = false
    if (forkBtnVisible) {
      await forkBtn.click()
      const forkMenu = page2
        .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
        .first()
      const forkMenuText = (await forkMenu.textContent({ timeout: 5000 }).catch(() => '')) ?? ''
      console.log(tag, 'fork menu text:', JSON.stringify(forkMenuText))
      const forkItem = forkMenu
        .locator('[role="menuitem"], button')
        .filter({ hasText: /New session|Standalone|Current|Fork/i })
        .first()
      if (await forkItem.isVisible().catch(() => false)) {
        await forkItem.click()
        await expect
          .poll(() => {
            const cur = routePath(page2)
            return cur.includes('/sessions/') && !cur.endsWith(`/${sessionId}`) ? cur : ''
          }, { timeout: 25000 })
          .not.toBe('')
          .catch(() => undefined)
        const maybeForked = routePath(page2).split('/').at(-1)
        if (maybeForked && maybeForked !== sessionId) {
          forkedSessionId = maybeForked
          const fViewport = page2.locator('[data-conversation-scroll-engine]')
          forkHistoryVisible = await fViewport
            .getByText(`Echo: [MARK:${m1}]`, { exact: false })
            .first()
            .isVisible({ timeout: 15000 })
            .catch(() => false)
          const fMarker = `${mode}-fork-${randomUUID().slice(0, 6)}`
          await sendAndWaitEcho(page2, fMarker)
          forkReplyOk = true
          forkAcpSeen = (await readAcpEvents(d.acpEventLogPath)).some(
            (ev) => ev.event === 'session-fork'
          )
        }
      } else {
        await page2.keyboard.press('Escape')
      }
    }
    console.log(
      tag,
      'fork result:',
      JSON.stringify({ forkBtnVisible, forkedSessionId, forkHistoryVisible, forkReplyOk, forkAcpSeen })
    )

    // ------------------------------------------------------------------
    // 2. New tab inside session -> first message -> reply -> survives restart
    // ------------------------------------------------------------------
    await d.navigateToSession(page2, sessionId)
    const newTabBtn = page2.getByRole('button', { name: 'New Tab', exact: true }).first()
    await expect(newTabBtn).toBeVisible({ timeout: 10000 })
    const tabCountBefore = await page2.locator('[role="tab"]').count()
    await newTabBtn.click()
    await expect
      .poll(() => page2.locator('[role="tab"]').count(), { timeout: 10000 })
      .toBeGreaterThan(tabCountBefore)
    const tabMarker = `${mode}-newtab-${randomUUID().slice(0, 6)}`
    await sendAndWaitEcho(page2, tabMarker)
    const newTabSessionId = routePath(page2).split('/').at(-1)
    console.log(tag, 'new tab reply ok; route session:', newTabSessionId)

    // Inspect capability cache for fork debugging
    const forkDiag = await page2.evaluate(async () => {
      const w = window as unknown as {
        __LODY_E2E_BRIDGE__?: {
          getState?: () => unknown
          listAgents?: () => unknown
        }
      }
      return {
        hasBridge: Boolean(w.__LODY_E2E_BRIDGE__),
        state: w.__LODY_E2E_BRIDGE__?.getState?.()
      }
    })
    console.log(tag, 'fork diag state:', JSON.stringify(forkDiag))

    // ------------------------------------------------------------------
    // 4a. In-session search finds early message
    // ------------------------------------------------------------------
    await d.navigateToSession(page2, sessionId)
    await page2.keyboard.press('Control+f')
    let searchInput = page2.locator('input[aria-label="Find in session"]:visible').first()
    let inSessionSearchVisible = await searchInput
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true)
      .catch(() => false)
    if (!inSessionSearchVisible) {
      const moreMenuBtn = page2.locator('button[aria-haspopup="menu"]:visible').last()
      if (await moreMenuBtn.isVisible().catch(() => false)) {
        await moreMenuBtn.click()
        const findItem = page2.getByRole('menuitem', { name: /Find in session/i }).first()
        if (await findItem.isVisible().catch(() => false)) {
          await findItem.click()
          searchInput = page2.locator('input[aria-label="Find in session"]:visible').first()
          inSessionSearchVisible = await searchInput
            .waitFor({ state: 'visible', timeout: 3000 })
            .then(() => true)
            .catch(() => false)
        } else {
          await page2.keyboard.press('Escape')
        }
      }
    }
    let inSessionMatchCount = ''
    if (inSessionSearchVisible) {
      await searchInput.fill(earlySearchToken)
      await expect
        .poll(
          async () => {
            const txt =
              (await page2
                .locator('[role="search"]:visible')
                .first()
                .textContent()
                .catch(() => '')) ?? ''
            return txt.match(/\b[1-9]\d*\s*\/\s*[1-9]\d*\b/)?.[0] ?? ''
          },
          { timeout: 8000 }
        )
        .not.toBe('')
        .catch(() => undefined)
      inSessionMatchCount =
        (await page2
          .locator('[role="search"]:visible')
          .first()
          .textContent()
          .then((txt) => txt?.match(/\b\d+\s*\/\s*\d+\b/)?.[0] ?? '')
          .catch(() => '')) ?? ''
      await page2.keyboard.press('Escape')
      await page2.keyboard.press('Escape')
    }
    console.log(
      tag,
      'in-session search:',
      JSON.stringify({ inSessionSearchVisible, inSessionMatchCount })
    )

    // 4b. CommandPalette title search & content search
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await page2.keyboard.press('Control+k')
    const paletteInput = page2
      .locator('[role="dialog"] input, input[placeholder*="Search"]')
      .first()
    await expect(paletteInput).toBeVisible({ timeout: 10000 })
    await paletteInput.fill('Synthetic Session Title')
    const paletteTitleFound = await page2
      .locator('[role="dialog"], [cmdk-root]')
      .getByText('Synthetic Session Title', { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 8000 })
      .then(() => true)
      .catch(() => false)
    await paletteInput.fill(earlySearchToken)
    await page2.waitForTimeout(1500)
    const paletteText =
      (await page2
        .locator('[role="dialog"], [cmdk-root]')
        .first()
        .textContent()
        .catch(() => '')) ?? ''
    const paletteFoundContent =
      paletteText.includes(earlySearchToken) && !/No commands or chats match/i.test(paletteText)
    console.log(
      tag,
      'command palette search:',
      JSON.stringify({ paletteTitleFound, paletteFoundContent, snippet: paletteText.slice(0, 240) })
    )
    await page2.keyboard.press('Escape')

    // ------------------------------------------------------------------
    // 3. Send failure user paths (entitlement denied, guest role, archived)
    //    + verify blocked subsequent message & recovery after edit/remove
    // ------------------------------------------------------------------
    await d.navigateToSession(page2, sessionId)

    // 3a: Entitlement disallowed (checkoutPending: true -> Forbidden).
    d.server.setBillingEntitlement(d.workspaceId, { checkoutPending: true })
    const failEntitlementToken = `${mode}-quota-${randomUUID().slice(0, 6)}`
    const composer2 = page2.locator(VISIBLE_COMPOSER_SELECTOR).first()
    const sendBtn2 = page2.locator('[data-testid="composer-send"]:visible').first()
    const viewport2 = page2.locator('[data-conversation-scroll-engine]:visible').first()
    await composer2.fill(`[MARK:${failEntitlementToken}]`)
    await expect(sendBtn2).toBeEnabled({ timeout: 10000 })
    await sendBtn2.click()
    await page2.waitForTimeout(2000)
    const quotaComposer = await readComposerText(page2)
    const quotaViewport = await viewport2.getByText(failEntitlementToken, { exact: false }).count()
    const quotaButtons = await viewport2
      .locator('button')
      .allTextContents()
      .then((list) => list.filter((t) => /Edit|Remove|Retry|Continue|Resend/i.test(t)))
      .catch(() => [])
    const quotaAlerts = await page2
      .locator('[role="alert"], [data-sonner-toast]')
      .allTextContents()
      .catch(() => [])
    console.log(
      tag,
      '3a entitlement denied:',
      JSON.stringify({
        inComposer: quotaComposer.includes(failEntitlementToken),
        inViewportCount: quotaViewport,
        quotaButtons,
        quotaAlerts
      })
    )

    // Follow-up message while A is failed/pending.
    const blockedToken = `${mode}-blocked-${randomUUID().slice(0, 6)}`
    d.server.setBillingEntitlement(d.workspaceId, null)
    let blockedDeliveredWhileFailed = false
    if (quotaViewport > 0 && !quotaComposer.includes(failEntitlementToken)) {
      await composer2.fill(`[MARK:${blockedToken}]`)
      if (await sendBtn2.isEnabled().catch(() => false)) {
        await sendBtn2.click()
        await page2.waitForTimeout(1500)
        blockedDeliveredWhileFailed =
          (await viewport2.getByText(`Echo: [MARK:${blockedToken}]`, { exact: false }).count()) > 0
      }
      // Now remove the failed message and check if blockedToken unblocks!
      const removeBtn = viewport2
        .getByRole('button', { name: /Remove local copy|Remove|Delete/i })
        .first()
      const editBtn = viewport2.getByRole('button', { name: 'Edit', exact: true }).first()
      if (await editBtn.isVisible().catch(() => false)) {
        await editBtn.click()
        await page2.waitForTimeout(500)
      } else if (await removeBtn.isVisible().catch(() => false)) {
        await removeBtn.click()
        await page2.waitForTimeout(500)
      }
    }
    const blockedEchoAfterUnblock = await viewport2
      .getByText(`Echo: [MARK:${blockedToken}]`, { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    console.log(
      tag,
      '3a follow-up blocking:',
      JSON.stringify({ blockedDeliveredWhileFailed, blockedEchoAfterUnblock })
    )

    // 3b: Guest (no write permission) — verify role downgrade behavior.
    d.server.setMemberRole(d.workspaceId, d.userId, 'guest')
    const guestToken = `${mode}-guest-${randomUUID().slice(0, 6)}`
    await composer2.fill(`[MARK:${guestToken}]`)
    await page2.waitForTimeout(500)
    if (await sendBtn2.isEnabled().catch(() => false)) {
      await sendBtn2.click()
      await page2.waitForTimeout(2000)
    }
    const guestViewportCount = await viewport2.getByText(guestToken, { exact: false }).count()
    const guestEchoCount = await viewport2
      .getByText(`Echo: [MARK:${guestToken}]`, { exact: false })
      .count()
    const guestAlerts = await page2
      .locator('[role="alert"], [data-sonner-toast]')
      .allTextContents()
      .catch(() => [])
    console.log(
      tag,
      '3b guest role send:',
      JSON.stringify({ guestViewportCount, guestEchoCount, guestAlerts })
    )
    d.server.setMemberRole(d.workspaceId, d.userId, 'owner')

    // Verify new tab message persisted across another cold restart.
    await d.closeApp()
    const page3 = await d.launch()
    await waitForRuntimeReady(page3)
    await d.navigateToSession(page3, sessionId)
    const tabCountAfterRestart = await page3.locator('[role="tab"]').count()
    let tabPersisted = false
    if (tabCountAfterRestart >= 2) {
      await page3.locator('[role="tab"]').nth(1).click()
      tabPersisted = await page3
        .locator('[data-conversation-scroll-engine]:visible')
        .getByText(`Echo: [MARK:${tabMarker}]`, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
    }
    console.log(
      tag,
      'new tab after restart:',
      JSON.stringify({ tabCountAfterRestart, tabPersisted })
    )

    // ------------------------------------------------------------------
    // 3c: Archive session via sidebar context menu, then try sending via
    //     direct navigation back to archived session (if composer is visible)
    // ------------------------------------------------------------------
    await d.navigateToSession(page3, sessionId)
    const projGroup3 = page3
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    const sRow3 = projGroup3.getByText('Synthetic Session Title', { exact: false }).first()
    let archivedSendResult: Record<string, unknown> = { archived: false }
    if (await sRow3.isVisible({ timeout: 10000 }).catch(() => false)) {
      await sRow3.click({ button: 'right' })
      await page3.getByRole('menuitem', { name: /Archive/i }).first().click()
      await page3.waitForTimeout(1000)
      await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${sessionId}`)
      await page3.waitForTimeout(1000)
      const archivedComposerVisible = await page3
        .locator(COMPOSER_SELECTOR)
        .first()
        .isEditable({ timeout: 3000 })
        .catch(() => false)
      const archivedBodyText =
        (await page3.locator('main, body').first().textContent().catch(() => '')) ?? ''
      let sentWhileArchived = false
      let archivedError = ''
      let archivedComposerKept = false
      if (archivedComposerVisible) {
        const archToken = `${mode}-archived-${randomUUID().slice(0, 6)}`
        await page3.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${archToken}]`)
        const archSend = page3.getByTestId('composer-send')
        if (await archSend.isEnabled({ timeout: 2000 }).catch(() => false)) {
          sentWhileArchived = true
          await archSend.click()
          await page3.waitForTimeout(1500)
          archivedComposerKept = (await readComposerText(page3)).includes(archToken)
          archivedError = (
            await page3.locator('[role="alert"], [data-sonner-toast]').allTextContents().catch(() => [])
          ).join(' | ')
        }
      }
      archivedSendResult = {
        archived: true,
        archivedComposerVisible,
        sentWhileArchived,
        archivedComposerKept,
        archivedError,
        showsArchivedBanner: /archived/i.test(archivedBodyText)
      }
    }
    console.log(tag, '3c archived send:', JSON.stringify(archivedSendResult))

    // Summary assertions (keep core invariants strict, report full diagnostic matrix).
    expect(afterSwitchEv?.outcome).toBe('scripted-quick')
    expect(afterRestartEv?.outcome).toBe('scripted-quick')
    expect(menuAfterRestart).toContain('Scripted Quick')
    expect(tabPersisted).toBe(true)
    expect(d.pageErrors).toEqual([])
    console.log(tag, 'projectName:', projectName, 'DONE')
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts(`session-flows-${mode}-failure`)
    throw error
  } finally {
    await d.dispose(failed)
  }
}

test('cloud session flows: roost session', async () => {
  await runSessionFlowsSuite('roost')
})

test('cloud session flows: legacy loro session', async () => {
  await runSessionFlowsSuite('loro')
})
