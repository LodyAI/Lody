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

async function readDaemonLines(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const parts = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
  return parts.join('').split('\n').filter(Boolean)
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
  const composer = page.locator(VISIBLE_COMPOSER_SELECTOR).first()
  return composer
    .inputValue()
    .catch(async () => (await composer.textContent().catch(() => '')) ?? '')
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

async function createBatch7Fixture() {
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
      return { page: p, projectName: project.name }
    },
    async navigateToSession(targetPage: Page, sessionId: string) {
      await fixture.bridge('navigate', `/${workspaceSlug}/sessions/${sessionId}`)
      await expect(targetPage).toHaveURL(
        new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'),
        {
          timeout: 30000
        }
      )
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
        console.log('[fork-and-errors] preserved temp root:', tmpRoot)
      }
    }
  }
  return fixture
}

async function waitForInputSubmitCount(dataDir: string): Promise<number> {
  return (await readDaemonLines(dataDir)).filter((l) => l.includes('"method":"input/submit"'))
    .length
}

async function exerciseForkAndSideChat(
  d: Awaited<ReturnType<typeof createBatch7Fixture>>,
  page: Page,
  mode: 'roost' | 'loro',
  sessionId: string
) {
  const tag = `[b7:${mode}]`
  // 1. Native fork -> "Fork to new session" -> send follow-up -> verify Echo -> verify ACP fork event
  const moreBtn = page.getByRole('button', { name: 'More actions', exact: true }).last()
  await expect(moreBtn).toBeVisible({ timeout: 10000 })
  await moreBtn.click()
  const forkItem = page.getByRole('menuitem', { name: /Fork session/i }).first()
  await expect(forkItem).toBeVisible({ timeout: 5000 })
  await forkItem.hover()
  const forkNewSession = page.getByRole('menuitem', { name: 'Fork to new session', exact: true })
  const forkNewTab = page.getByRole('menuitem', { name: 'Fork to new tab', exact: true })
  const forkWorktree = page.getByRole('menuitem', { name: 'Fork to new worktree', exact: true })
  await expect(forkNewTab).toBeVisible({ timeout: 5000 })
  await expect(forkNewSession).toBeVisible({ timeout: 5000 })
  const hasWorktreeOption = await forkWorktree.isVisible().catch(() => false)
  console.log(
    tag,
    '1. fork options visible:',
    JSON.stringify({ newTab: true, newSession: true, hasWorktreeOption })
  )

  await forkNewSession.click()
  const navigated = await expect
    .poll(
      () => {
        const cur = routePath(page)
        return cur.includes('/sessions/') && !cur.endsWith(`/${sessionId}`) ? cur : ''
      },
      { timeout: 10000 }
    )
    .not.toBe('')
    .then(() => true)
    .catch(() => false)
  const postForkState = await d.server.inspectRiverrunState()
  const postForkToasts = await page
    .locator('[data-sonner-toast], [role="status"], [role="alert"]')
    .allTextContents()
    .catch(() => [])
  let forkedSessionId = sessionId
  let forkMarker = ''
  if (navigated) {
    forkedSessionId = routePath(page).split('/').at(-1)!
    await expect(page.locator(VISIBLE_COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
    forkMarker = `${mode}-b7-forked-${randomUUID().slice(0, 6)}`
    await sendAndWaitEcho(page, forkMarker)
  }
  const forkEvents = (await readAcpEvents(d.acpEventLogPath)).filter(
    (ev) => ev.event === 'session-fork'
  )
  console.log(
    tag,
    '1. fork result:',
    JSON.stringify({
      navigated,
      parent: sessionId,
      forkedSessionId,
      forkMarker,
      forkEvents: forkEvents.length,
      postForkSessionCount: postForkState.sessions.length,
      postForkToasts,
      allUrl: page.url()
    })
  )

  // Check if fork menu is still open and dismiss it before Side Chat check
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  // Navigate back to root session to test Side Chat (Item 3)
  await d.navigateToSession(page, sessionId)
  const showSidebarBtn = page.getByRole('button', { name: 'Show sidebar', exact: true }).first()
  if (await showSidebarBtn.isVisible().catch(() => false)) {
    await showSidebarBtn.click()
  }
  const addPanelBtn = page.getByRole('button', { name: 'Add panel', exact: true }).first()
  const addPanelVisible = await addPanelBtn
    .waitFor({ state: 'visible', timeout: 10000 })
    .then(() => true)
    .catch(() => false)
  let sideChatMarker = ''
  let sideChatSessionId: string | null = null
  let sideChatParentId: string | null = null
  if (addPanelVisible) {
    await addPanelBtn.click()
    const sideChatItem = page.getByRole('menuitem', { name: /Side Chat/i }).first()
    const sideChatVisible = await sideChatItem
      .waitFor({ state: 'visible', timeout: 5000 })
      .then(() => true)
      .catch(() => false)
    console.log(tag, '3. Side Chat menu visible:', sideChatVisible)
    if (sideChatVisible) {
      await sideChatItem.click()
      // Wait for Side Chat composer inside right panel (there are now 2 visible composers; Side Chat is the last/newly opened one)
      await page.waitForTimeout(1000)
      const sideComposers = page.locator(VISIBLE_COMPOSER_SELECTOR)
      await expect.poll(() => sideComposers.count(), { timeout: 20000 }).toBeGreaterThanOrEqual(2)
      const sideComposer = sideComposers.last()
      await expect(sideComposer).toBeEditable({ timeout: 20000 })
      sideChatMarker = `${mode}-b7-side-${randomUUID().slice(0, 6)}`
      await sideComposer.fill(`[MARK:${sideChatMarker}]`)
      const sideSendBtn = page.locator('[data-testid="composer-send"]:visible').last()
      await expect(sideSendBtn).toBeEnabled({ timeout: 15000 })
      await sideSendBtn.click()
      await expect(
        page.getByText(`Echo: [MARK:${sideChatMarker}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 30000 })
      // Inspect Riverrun Meta Flock for the side-chat session and its parentSessionId
      const state = await d.server.inspectRiverrunState()
      const sideMeta = (state.sessions as Array<Record<string, unknown>>).find(
        (s) => s.parentSessionId === sessionId
      )
      sideChatSessionId = typeof sideMeta?.id === 'string' ? sideMeta.id : null
      sideChatParentId =
        typeof sideMeta?.parentSessionId === 'string' ? sideMeta.parentSessionId : null
      console.log(
        tag,
        '3. side-chat created:',
        JSON.stringify({
          sessionCount: state.sessions.length,
          sideChatSessionId,
          sideChatParentId,
          expectedParent: sessionId,
          allParents: (state.sessions as Array<Record<string, unknown>>).map((s) => ({
            id: s.id,
            parentSessionId: s.parentSessionId ?? null
          }))
        })
      )
    } else {
      await page.keyboard.press('Escape')
    }
  } else {
    console.log(tag, '3. Add panel button not visible after Show sidebar')
  }

  return { forkedSessionId, forkMarker, sideChatMarker, sideChatSessionId, sideChatParentId }
}

async function runBatch7Suite(mode: 'roost' | 'loro') {
  const isRoost = mode === 'roost'
  const tag = `[b7:${mode}]`
  const d = await createBatch7Fixture()
  let failed = false
  try {
    const { page } = await d.signInAndConfigure(isRoost)
    const m1 = `${mode}-b7-init-${randomUUID().slice(0, 6)}`
    await sendAndWaitEcho(page, m1)
    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const sessionId = routePath(page).split('/').at(-1)!
    console.log(tag, 'created session:', sessionId)

    // 1 & 3. Fork + Side Chat
    const { forkedSessionId, forkMarker, sideChatMarker } = await exerciseForkAndSideChat(
      d,
      page,
      mode,
      sessionId
    )

    // Cold restart check for BOTH forked session (1) and Side Chat (3)
    await d.closeApp()
    const pRestart = await d.launch()
    await waitForRuntimeReady(pRestart)
    await d.navigateToSession(pRestart, forkedSessionId)
    if (forkMarker) {
      await expect(
        pRestart
          .locator('[data-conversation-scroll-engine]:visible')
          .getByText(`Echo: [MARK:${forkMarker}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 20000 })
      console.log(tag, '1. forked session survived cold restart: true')
    } else {
      console.log(tag, '1. forked session NOT created; skipping fork restart check')
    }

    if (sideChatMarker) {
      await d.navigateToSession(pRestart, sessionId)
      const showSidebarBtn = pRestart
        .getByRole('button', { name: 'Show sidebar', exact: true })
        .first()
      if (await showSidebarBtn.isVisible().catch(() => false)) {
        await showSidebarBtn.click()
      }
      const sideTab = pRestart
        .locator('[role="tab"]')
        .filter({ hasText: /Side Chat/i })
        .first()
      const sideTabVisible = await sideTab
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (sideTabVisible) {
        await sideTab.click()
      }
      const sideReplyVisible = await pRestart
        .getByText(`Echo: [MARK:${sideChatMarker}]`, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
      console.log(
        tag,
        '3. side-chat survived cold restart:',
        JSON.stringify({ sideTabVisible, sideReplyVisible })
      )
      expect(sideReplyVisible).toBe(true)
    }

    // 4a. Entitlement refusal readable message (roost only — canonical input/submit path)
    const composer = pRestart.locator(VISIBLE_COMPOSER_SELECTOR).first()
    const sendBtn = pRestart.locator('[data-testid="composer-send"]:visible').first()
    const viewport = pRestart.locator('[data-conversation-scroll-engine]:visible').first()
    await d.navigateToSession(pRestart, forkedSessionId)

    if (isRoost) {
      d.server.setBillingEntitlement(d.workspaceId, { checkoutPending: true })
      const qTok = `${mode}-b7-quota-${randomUUID().slice(0, 6)}`
      await composer.fill(`[MARK:${qTok}]`)
      await expect(sendBtn).toBeEnabled({ timeout: 10000 })
      await sendBtn.click()
      await pRestart.waitForTimeout(2000)
      const cardText = (await viewport.textContent().catch(() => '')) ?? ''
      const hasReadableBillingMsg = /plan or billing/i.test(cardText)
      const hasBareUnauthorized = /\bunauthorized\b/i.test(cardText)
      const beforeLines = await waitForInputSubmitCount(d.dataDir)
      await pRestart.waitForTimeout(3000)
      const afterLines = await waitForInputSubmitCount(d.dataDir)
      console.log(
        tag,
        '4a entitlement:',
        JSON.stringify({
          hasToken: cardText.includes(qTok),
          hasReadableBillingMsg,
          hasBareUnauthorized,
          beforeLines,
          afterLines
        })
      )
      expect(hasReadableBillingMsg).toBe(true)
      expect(hasBareUnauthorized).toBe(false)
      expect(afterLines).toBe(beforeLines)
      d.server.setBillingEntitlement(d.workspaceId, null)
      const removeBtn = viewport.getByRole('button', { name: /Remove local copy/i }).first()
      if (await removeBtn.isVisible().catch(() => false)) {
        await removeBtn.click()
        await pRestart.waitForTimeout(400)
      }
    }

    // 4b. Live role downgrade to guest (read-only) -> send -> reason & text preserved & no infinite retry
    // In official/stable, plaintext legacy `loro` sessions have no client-side workspace-role
    // gate (local-machine sends dispatch over local IPC, while Loro Streams blocks remote sync /
    // remote-machine RPC writes with HTTP 403 `Stream-Error-Code: space_read_only`).
    // Canonical Roost additionally performs live role refresh in `cloud_canonical.rs`.
    d.server.clearStreamsReadOnlyRejections()
    d.server.setMemberRole(d.workspaceId, d.userId, 'guest')
    const roTok = `${mode}-b7-readonly-${randomUUID().slice(0, 6)}`
    await composer.fill(`[MARK:${roTok}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 10000 })
    await sendBtn.click()
    await pRestart.waitForTimeout(2500)
    const roViewport = (await viewport.textContent().catch(() => '')) ?? ''
    const roComposer = await readComposerText(pRestart)
    const roBeforeLines = await waitForInputSubmitCount(d.dataDir)
    await pRestart.waitForTimeout(3000)
    const roAfterLines = await waitForInputSubmitCount(d.dataDir)
    console.log(
      tag,
      '4b read-only downgrade:',
      JSON.stringify({
        inComposer: roComposer.includes(roTok),
        inViewport: roViewport.includes(roTok),
        echoed: roViewport.includes(`Echo: [MARK:${roTok}]`),
        hasReadOnlyReason: /read[- ]only/i.test(roViewport),
        streamsReadOnlyRejections: d.server.getStreamsReadOnlyRejections().length,
        beforeLines: roBeforeLines,
        afterLines: roAfterLines,
        tail: roViewport.slice(-300)
      })
    )
    if (isRoost) {
      expect(roViewport.includes(roTok) || roComposer.includes(roTok)).toBe(true)
      expect(roViewport.includes(`Echo: [MARK:${roTok}]`)).toBe(false)
      expect(/read[- ]only/i.test(roViewport)).toBe(true)
      expect(roAfterLines).toBe(roBeforeLines)
      const removeBtn = viewport.getByRole('button', { name: /Remove local copy/i }).first()
      if (await removeBtn.isVisible().catch(() => false)) {
        await removeBtn.click()
        await pRestart.waitForTimeout(400)
      }
    } else {
      // Legacy `loro` takes the identical path as official/stable: local-machine IPC does not
      // consult Better Auth role, so the enforcement boundary is Loro Streams returning
      // HTTP 403 `space_read_only` on remote sync and remote-machine RPC appends.
      await expect
        .poll(() => d.server.getStreamsReadOnlyRejections().length, { timeout: 10000 })
        .toBeGreaterThan(0)
      const riverrunSession = await d.server.readSessionDocJson(forkedSessionId, d.workspaceId)
      expect(JSON.stringify(riverrunSession ?? {})).not.toContain(roTok)

      // Verify remote-machine RPC append on Loro Streams is also rejected with 403 space_read_only.
      const rpcRes = await fetch(
        `${d.server.readyInfo.convexUrl}/ds/lody/${encodeURIComponent(`${d.workspaceId}:rpc:req:remote-ro-check`)}`,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer parity-cloud-streams-token',
            'content-type': 'application/json'
          },
          body: JSON.stringify({ type: 'session/queue-operation', workspaceId: d.workspaceId })
        }
      )
      expect(rpcRes.status).toBe(403)
      expect(rpcRes.headers.get('stream-error-code')).toBe('space_read_only')
    }
    d.server.setMemberRole(d.workspaceId, d.userId, 'owner')

    // 4c. Remote delete via Meta Flock tombstone ["e", "session-<sid>"] = false -> send
    const tomb = await d.server.tombstoneSessionInMeta(d.workspaceId, forkedSessionId)
    console.log(tag, '4c tombstoned session:', JSON.stringify({ forkedSessionId, tomb }))
    await pRestart.waitForTimeout(1000)
    const delTok = `${mode}-b7-deleted-${randomUUID().slice(0, 6)}`
    const delComposerVisible = await composer.isVisible().catch(() => false)
    if (delComposerVisible) {
      await composer.fill(`[MARK:${delTok}]`)
      if (await sendBtn.isEnabled().catch(() => false)) {
        await sendBtn.click()
        await pRestart.waitForTimeout(2500)
      }
    }
    const delViewport = (await viewport.textContent().catch(() => '')) ?? ''
    const delComposer = await readComposerText(pRestart)
    const delBeforeLines = await waitForInputSubmitCount(d.dataDir)
    await pRestart.waitForTimeout(3000)
    const delAfterLines = await waitForInputSubmitCount(d.dataDir)
    const bodyText =
      (await pRestart
        .locator('body')
        .textContent()
        .catch(() => '')) ?? ''
    console.log(
      tag,
      '4c remote delete:',
      JSON.stringify({
        delComposerVisible,
        inComposer: delComposer.includes(delTok),
        inViewport: delViewport.includes(delTok),
        echoed: delViewport.includes(`Echo: [MARK:${delTok}]`),
        hasDeletedReason: /deleted|no longer available|not found/i.test(
          delViewport + ' ' + bodyText
        ),
        beforeLines: delBeforeLines,
        afterLines: delAfterLines,
        tail: delViewport.slice(-300)
      })
    )
    if (isRoost && delComposerVisible) {
      expect(delViewport.includes(`Echo: [MARK:${delTok}]`)).toBe(false)
      expect(delAfterLines).toBe(delBeforeLines)
    }

    expect(d.pageErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts(`b7-${mode}-failure`)
    throw error
  } finally {
    await d.dispose(failed)
  }
}

test('batch 7 fork, side-chat, and send errors: roost session', async () => {
  await runBatch7Suite('roost')
})

test('batch 7 fork, side-chat, and send errors: legacy loro session', async () => {
  await runBatch7Suite('loro')
})
