import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse
} from 'node:http'
import { createConnection, createServer, type Socket } from 'node:net'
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
  process.env.LODY_RECOVERY_RUST_LOG?.trim() ||
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug,lody_runtime::loro_session_runner=debug,lody_runtime::kernel_action_exec=debug,lody_runtime::acp_resume_handover=debug,lody_agent::session=debug'

test.setTimeout(300000)

interface AcpEvent {
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
  outcome?: string
  stop_reason?: string
}

interface FaultProxy {
  readonly port: number
  readonly url: string
  setOffline(offline: boolean): void
  setBlockVisibility(block: boolean): void
  getBlockedVisibilityHits(): number
  getDroppedOrRejected(): number
  close(): Promise<void>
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

async function createFaultProxy(listenPort: number, targetPort: () => number): Promise<FaultProxy> {
  let offline = false
  let blockVisibility = false
  let blockedVisibilityHits = 0
  let droppedOrRejected = 0
  const sockets = new Set<Socket>()

  const isVisibilityQuery = (path: string | undefined, body: Buffer): boolean => {
    if (!path?.startsWith('/api/query')) return false
    const text = body.toString('utf8')
    return (
      text.includes('machines:listVisibleMachines') ||
      text.includes('localProjects:listVisibleLocalProjects') ||
      text.includes('machines:listSessionAccess')
    )
  }

  const server = createHttpServer((req, res) => {
    if (offline) {
      droppedOrRejected += 1
      req.socket.destroy()
      return
    }
    const forward = (body?: Buffer) => {
      const upstream = httpRequest(
        {
          host: '127.0.0.1',
          port: targetPort(),
          method: req.method,
          path: req.url,
          headers: req.headers
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
          upstreamRes.pipe(res)
        }
      )
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502).end()
        else res.destroy()
      })
      if (body && body.length > 0) upstream.end(body)
      else req.pipe(upstream)
    }

    if (blockVisibility && req.method === 'POST' && req.url?.startsWith('/api/query')) {
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        if (isVisibilityQuery(req.url, body)) {
          blockedVisibilityHits += 1
          res
            .writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ status: 'error', errorMessage: 'Service Unavailable' }))
          return
        }
        forward(body)
      })
      return
    }
    forward()
  })

  server.on('upgrade', (req, clientSocket, head) => {
    if (offline) {
      droppedOrRejected += 1
      clientSocket.destroy()
      return
    }
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort() }, () => {
      const headers = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
      }
      upstream.write(`${headers.join('\r\n')}\r\n\r\n`)
      if (head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    sockets.add(clientSocket as Socket)
    sockets.add(upstream)
    const dropBoth = () => {
      sockets.delete(clientSocket as Socket)
      sockets.delete(upstream)
      clientSocket.destroy()
      upstream.destroy()
    }
    clientSocket.on('error', dropBoth)
    upstream.on('error', dropBoth)
    clientSocket.on('close', () => {
      sockets.delete(clientSocket as Socket)
      upstream.destroy()
    })
    upstream.on('close', () => {
      sockets.delete(upstream)
      clientSocket.destroy()
    })
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(listenPort, '127.0.0.1', () => resolveListen())
  })

  return {
    port: listenPort,
    url: `http://127.0.0.1:${listenPort}`,
    setOffline(next: boolean) {
      offline = next
      if (next) {
        for (const sock of Array.from(sockets)) {
          droppedOrRejected += 1
          sock.destroy()
        }
        sockets.clear()
      }
    },
    setBlockVisibility(next: boolean) {
      blockVisibility = next
    },
    getBlockedVisibilityHits() {
      return blockedVisibilityHits
    },
    getDroppedOrRejected() {
      return droppedOrRejected
    },
    close() {
      for (const sock of Array.from(sockets)) sock.destroy()
      sockets.clear()
      return new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
  }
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

async function readAppServerPid(dataDir: string): Promise<number | null> {
  const metaPath = join(dataDir, 'run', 'app-server.json')
  if (!existsSync(metaPath)) return null
  try {
    const raw = JSON.parse(await readFile(metaPath, 'utf8')) as { pid?: unknown }
    return typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null
  } catch {
    return null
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
}

async function killElectronHard(app: ElectronApplication): Promise<void> {
  const child = app.process()
  const exited = new Promise<void>((resolveExit) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolveExit()
      return
    }
    child.once('exit', () => resolveExit())
  })
  try {
    child.kill('SIGKILL')
  } catch {
    // Already exited.
  }
  await exited
}

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

interface RecoveryFixture {
  readonly tmpRoot: string
  readonly dataDir: string
  readonly acpEventLogPath: string
  readonly consoleLogPath: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly proxy: FaultProxy
  readonly pageErrors: string[]
  readonly consoleLines: string[]
  app?: ElectronApplication
  page?: Page
  launch(options?: { allowOrphanCleanup?: boolean }): Promise<Page>
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(options: { roost: boolean }): Promise<void>
  configure(): Promise<{ projectName: string }>
  signInAndOpenWorkspace(options: { roost: boolean }): Promise<Page>
  saveFailureArtifacts(prefix: string): Promise<void>
  dispose(failed: boolean): Promise<void>
}

async function createRecoveryFixture(): Promise<RecoveryFixture> {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox } = await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

  const proxyPort = await getFreePort()
  let upstreamPort = 0
  const proxy = await createFaultProxy(proxyPort, () => upstreamPort)

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: proxy.url,
    startDaemon: false,
    seedE2ee: false
  })
  upstreamPort = Number(new URL(server.internalHttpOrigin).port)

  const {
    workspaceId,
    workspaceSlug,
    testAccount: { email, password }
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
  box.own(server.close)
  box.own(() => proxy.close())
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
    if (request.socket.localPort !== upstreamPort) return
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

  const fixture: RecoveryFixture = {
    tmpRoot,
    dataDir,
    acpEventLogPath: server.acpEventLogPath,
    consoleLogPath,
    workspaceId,
    workspaceSlug,
    proxy,
    pageErrors: [],
    consoleLines: [],
    async launch(options?: { allowOrphanCleanup?: boolean }) {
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
        LODY_E2E_SELFHOST_URL: proxy.url,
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
      if (options?.allowOrphanCleanup) {
        try {
          await expect
            .poll(() => fixture.invoke('app.getAppServerBridgeStatus'), { timeout: 10000 })
            .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
        } catch {
          const orphanPid = await readAppServerPid(dataDir)
          console.log(
            '[recovery] ORPHAN_DEADLOCK detected after Electron SIGKILL; orphan pid:',
            orphanPid
          )
          await closeDesktopApp(fixture.app!).catch(() => undefined)
          fixture.app = undefined
          if (orphanPid !== null) {
            try {
              process.kill(orphanPid, 'SIGKILL')
            } catch {
              // Already exited.
            }
          }
          // Relaunch cleanly once the orphaned lody-app-server is gone to check message durability.
          return await fixture.launch()
        }
      } else {
        await expect
          .poll(() => fixture.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
          .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
      }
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
    async presetPage({ roost }) {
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
        args: ['--event-log', server.acpEventLogPath]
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
    async signInAndOpenWorkspace({ roost }) {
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
      if (existsSync(server.acpEventLogPath)) {
        await cp(server.acpEventLogPath, test.info().outputPath('acp-events.jsonl')).catch(
          () => undefined
        )
      }
    },
    async dispose(failed: boolean) {
      proxy.setOffline(false)
      if (fixture.app) {
        await closeDesktopApp(fixture.app).catch(() => undefined)
        fixture.app = undefined
      }
      await box.close().catch(() => undefined)
      if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
  return fixture
}

async function navigateToSession(page: Page, d: RecoveryFixture, sessionId: string) {
  await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${sessionId}`)
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 30000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
}

async function readComposerText(page: Page): Promise<string> {
  const composer = page.locator(COMPOSER_SELECTOR).first()
  return await composer.inputValue().catch(async () => (await composer.textContent()) ?? '')
}

async function runRecoverySuite(mode: 'roost' | 'loro') {
  const roost = mode === 'roost'
  const tag = `[recovery:${mode}]`
  const d = await createRecoveryFixture()
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost })
    const { projectName } = await d.configure()

    // Create session via real UI composer.
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendBtn = page.getByTestId('composer-send')
    const stopBtn = page.getByTestId('composer-stop')
    const initToken = `${mode}-init-${randomUUID().slice(0, 8)}`
    await composer.fill(`[MARK:${initToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 15000 })
    await sendBtn.click()

    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const sessionId = routePath(page).split('/').at(-1)!
    const viewport = page.locator('[data-conversation-scroll-engine]')
    await expect(
      viewport.getByText(`Echo: [MARK:${initToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 30000 })
    console.log(tag, 'created session:', sessionId)

    // ------------------------------------------------------------------
    // Scenario 1: Mid-stream cloud disconnect & restore
    // ------------------------------------------------------------------
    const barrierDir = join(d.tmpRoot, `hold-${mode}-${randomUUID().slice(0, 8)}`)
    await mkdir(barrierDir, { recursive: true })
    await composer.fill(`[SCRIPTED:HOLD:${barrierDir}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 15000 })
    await sendBtn.click()

    await expect.poll(() => existsSync(join(barrierDir, 'entered')), { timeout: 25000 }).toBe(true)
    await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })
    await expect(stopBtn).toBeVisible({ timeout: 10000 })

    const droppedBefore = d.proxy.getDroppedOrRejected()
    d.proxy.setOffline(true)
    await page.waitForTimeout(2500)
    const droppedDuring = d.proxy.getDroppedOrRejected() - droppedBefore
    console.log(tag, 'S1 offline dropped/rejected sockets:', droppedDuring)

    d.proxy.setOffline(false)
    await writeFile(join(barrierDir, 'release'), '', 'utf8')
    await expect(viewport.getByText('Hold released.', { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    await expect(stopBtn).toHaveCount(0, { timeout: 20000 })
    await expect(sendBtn).toBeVisible({ timeout: 10000 })

    const holdStartedCount = await viewport.getByText('Hold started.', { exact: false }).count()
    const holdReleasedCount = await viewport.getByText('Hold released.', { exact: false }).count()
    console.log(
      tag,
      'S1 counts:',
      JSON.stringify({ holdStartedCount, holdReleasedCount, droppedDuring })
    )
    expect(droppedDuring).toBeGreaterThan(0)
    expect(holdStartedCount).toBe(1)
    expect(holdReleasedCount).toBe(1)

    // ------------------------------------------------------------------
    // Scenario 5: Archive / rename while offline -> check rollback + feedback
    // ------------------------------------------------------------------
    const projectGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    const sessionRow = projectGroup.getByText('Synthetic Session Title', { exact: false }).first()
    await expect(sessionRow).toBeVisible({ timeout: 15000 })

    // 5a: Rename while offline.
    d.proxy.setOffline(true)
    await sessionRow.click({ button: 'right' })
    const renameItem = page.getByRole('menuitem', { name: /Rename/i }).first()
    const renameVisible = await renameItem.isVisible().catch(() => false)
    if (renameVisible) {
      await renameItem.click()
      const renameInput = page.locator('[role="dialog"] textarea').first()
      await expect(renameInput).toBeVisible({ timeout: 5000 })
      const offlineTitle = `Offline Rename ${mode}`
      await renameInput.fill(offlineTitle)
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await page.waitForTimeout(1000)
      const toastsAfterRename = await page
        .locator('[data-sonner-toast], [role="status"], [role="alert"]')
        .allTextContents()
      const renamedVisibleOffline = await projectGroup
        .getByText(offlineTitle, { exact: false })
        .count()
      const origVisibleOffline = await projectGroup
        .getByText('Synthetic Session Title', { exact: false })
        .count()
      console.log(
        tag,
        'S5a rename while offline:',
        JSON.stringify({ toastsAfterRename, renamedVisibleOffline, origVisibleOffline })
      )
      // Close dialog if still open on error, or restore original title if rename committed locally.
      if (
        await page
          .locator('[role="dialog"]')
          .isVisible()
          .catch(() => false)
      ) {
        await page.keyboard.press('Escape')
      } else if (renamedVisibleOffline > 0) {
        d.proxy.setOffline(false)
        await page.waitForTimeout(500)
        const renamedRow = projectGroup.getByText(offlineTitle, { exact: false }).first()
        await renamedRow.click({ button: 'right' })
        await page
          .getByRole('menuitem', { name: /Rename/i })
          .first()
          .click()
        const restoreInput = page.locator('[role="dialog"] textarea').first()
        await restoreInput.fill('Synthetic Session Title')
        await page.getByRole('button', { name: 'Save', exact: true }).click()
        await expect(
          projectGroup.getByText('Synthetic Session Title', { exact: false }).first()
        ).toBeVisible({ timeout: 10000 })
        d.proxy.setOffline(true)
      }
    } else {
      await page.keyboard.press('Escape')
      console.log(tag, 'S5a rename menu item not visible')
    }

    // 5b: Archive while offline.
    await sessionRow.click({ button: 'right' })
    const archiveItem = page.getByRole('menuitem', { name: /Archive/i }).first()
    await expect(archiveItem).toBeVisible({ timeout: 5000 })
    await archiveItem.click()
    await page.waitForTimeout(1500)
    const toastAfterArchiveOffline = await page
      .locator('[data-sonner-toast], [role="status"], [role="alert"]')
      .allTextContents()
    const rowCountDuringOffline = await projectGroup
      .getByText('Synthetic Session Title', { exact: false })
      .count()
    console.log(
      tag,
      'S5b archive while offline:',
      JSON.stringify({ toastAfterArchiveOffline, rowCountDuringOffline })
    )
    d.proxy.setOffline(false)
    await page.waitForTimeout(1500)
    const rowCountAfterRestore = await projectGroup
      .getByText('Synthetic Session Title', { exact: false })
      .count()
    console.log(tag, 'S5b archive after restore rowCount:', rowCountAfterRestore)
    // If archive succeeded locally against daemon and persisted after restore, restore it for S3/S4/S2.
    if (rowCountAfterRestore === 0) {
      await d.bridge('navigate', `/${d.workspaceSlug}/archive`)
      const restoreBtn = page.getByRole('button', { name: /Restore/i }).first()
      await expect(restoreBtn).toBeVisible({ timeout: 15000 })
      await restoreBtn.click()
      await navigateToSession(page, d, sessionId)
    }

    // ------------------------------------------------------------------
    // Scenario 3: Kill lody-app-server while running -> auto-recover & send
    // ------------------------------------------------------------------
    const oldPid = await readAppServerPid(d.dataDir)
    console.log(tag, 'S3 killing lody-app-server pid:', oldPid)
    expect(oldPid).not.toBeNull()
    const killStartedAt = Date.now()
    process.kill(oldPid!, 'SIGKILL')

    await expect
      .poll(
        async () => {
          const curPid = await readAppServerPid(d.dataDir)
          const status = await d
            .invoke<{ active?: boolean; bridgeReady?: boolean }>('app.getAppServerBridgeStatus')
            .catch(() => null)
          return curPid !== null && curPid !== oldPid && status?.active && status?.bridgeReady
            ? curPid
            : null
        },
        { timeout: 45000 }
      )
      .not.toBeNull()
    const newPid = await readAppServerPid(d.dataDir)
    console.log(tag, 'S3 recovered new pid:', newPid, 'elapsedMs:', Date.now() - killStartedAt)

    await expect(composer).toBeEditable({ timeout: 20000 })
    const afterKillToken = `${mode}-afterkill-${randomUUID().slice(0, 8)}`
    await composer.fill(`[MARK:${afterKillToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 15000 })
    await sendBtn.click()
    await expect(
      viewport.getByText(`Echo: [MARK:${afterKillToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 35000 })
    const s3AcpMatches = (await readAcpEvents(d.acpEventLogPath)).filter(
      (ev) => ev.event === 'prompt-start' && ev.mode === 'reply' && ev.marker === afterKillToken
    )
    console.log(tag, 'S3 after-kill promptCount:', s3AcpMatches.length)
    expect(s3AcpMatches.length).toBe(1)

    // ------------------------------------------------------------------
    // Scenario 2: Send while offline -> restore -> delivered once (or record retry bug)
    // ------------------------------------------------------------------
    const offlineToken = `${mode}-offline-${randomUUID().slice(0, 8)}`
    d.proxy.setOffline(true)
    await composer.fill(`[MARK:${offlineToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 10000 })
    await sendBtn.click()
    await page.waitForTimeout(1000)

    const s2ComposerWhileOffline = await readComposerText(page)
    const s2ViewportWhileOffline = await viewport
      .getByText(`[MARK:${offlineToken}]`, { exact: false })
      .count()
    console.log(
      tag,
      'S2 while offline:',
      JSON.stringify({
        inComposer: s2ComposerWhileOffline.includes(offlineToken),
        inViewportCount: s2ViewportWhileOffline
      })
    )
    expect(s2ComposerWhileOffline.includes(offlineToken) || s2ViewportWhileOffline > 0).toBe(true)

    d.proxy.setOffline(false)
    let s2AutoDelivered = true
    let s2ContinueSendingWorked: boolean | null = null
    let s2EditResendWorked: boolean | null = null
    let s2MessageLostAfterEdit = false
    try {
      await expect(
        viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 15000 })
    } catch {
      s2AutoDelivered = false
      const retryBtn = page.getByRole('button', { name: /Continue sending|Retry|Resend/i }).first()
      const retryVisible = await retryBtn.isVisible().catch(() => false)
      const viewportErrText = await viewport
        .locator('[role="alert"], button')
        .allTextContents()
        .catch(() => [])
      console.log(
        tag,
        'S2 did NOT auto-deliver; retryBtnVisible:',
        retryVisible,
        'alerts/buttons:',
        JSON.stringify(viewportErrText.filter((t) => t.trim().length > 0))
      )
      if (retryVisible) {
        await retryBtn.click()
        try {
          await expect(
            viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
          ).toBeVisible({ timeout: 8000 })
          s2ContinueSendingWorked = true
        } catch {
          s2ContinueSendingWorked = false
          const editBtn = page.getByRole('button', { name: 'Edit', exact: true }).first()
          if (await editBtn.isVisible().catch(() => false)) {
            await editBtn.click()
            await page.waitForTimeout(800)
            const afterEditComposer = await readComposerText(page)
            const afterEditViewport = await viewport
              .getByText(offlineToken, { exact: false })
              .count()
            s2EditResendWorked = afterEditComposer.includes(offlineToken)
            s2MessageLostAfterEdit = !s2EditResendWorked && afterEditViewport === 0
            if (s2EditResendWorked) {
              await expect(sendBtn).toBeEnabled({ timeout: 5000 })
              await sendBtn.click()
              await expect(
                viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
              ).toBeVisible({ timeout: 30000 })
            }
          }
        }
      } else if ((await readComposerText(page)).includes(offlineToken)) {
        await sendBtn.click()
        await expect(
          viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
        ).toBeVisible({ timeout: 30000 })
      }
    }
    const s2AcpMatches = (await readAcpEvents(d.acpEventLogPath)).filter(
      (ev) => ev.event === 'prompt-start' && ev.mode === 'reply' && ev.marker === offlineToken
    )
    console.log(
      tag,
      'S2 delivered:',
      JSON.stringify({
        autoDelivered: s2AutoDelivered,
        continueSendingWorked: s2ContinueSendingWorked,
        editResendWorked: s2EditResendWorked,
        messageLostAfterEdit: s2MessageLostAfterEdit,
        acpPromptCount: s2AcpMatches.length
      })
    )

    // ------------------------------------------------------------------
    // Scenario 4: Force-close app (SIGKILL) right after clicking Send while offline
    // ------------------------------------------------------------------
    const sigkillToken = `${mode}-sigkill-${randomUUID().slice(0, 8)}`
    d.proxy.setOffline(true)
    await composer.fill(`[MARK:${sigkillToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 10000 })
    await sendBtn.click()
    await page.waitForTimeout(200)
    await killElectronHard(d.app!)
    d.app = undefined

    d.proxy.setOffline(false)
    const page2 = await d.launch({ allowOrphanCleanup: true })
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
    await navigateToSession(page2, d, sessionId)
    const viewport2 = page2.locator('[data-conversation-scroll-engine]')
    await page2.waitForTimeout(2000)
    const s4InComposer = (await readComposerText(page2)).includes(sigkillToken)
    const s4InViewport = await viewport2.getByText(sigkillToken, { exact: false }).count()
    const s4AcpMatches = (await readAcpEvents(d.acpEventLogPath)).filter(
      (ev) => ev.event === 'prompt-start' && ev.mode === 'reply' && ev.marker === sigkillToken
    )
    console.log(
      tag,
      'S4 after SIGKILL + restart:',
      JSON.stringify({
        inComposer: s4InComposer,
        inViewportCount: s4InViewport,
        acpPromptCount: s4AcpMatches.length
      })
    )

    // Strict product assertions at the end so all 5 scenarios always emit full evidence first.
    expect(s2AcpMatches.length).toBe(1)
    expect(s4InComposer || s4InViewport > 0).toBe(true)
    expect(s4AcpMatches.length).toBeLessThanOrEqual(1)
    expect(d.pageErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts(`recovery-${mode}-failure`)
    throw error
  } finally {
    await d.dispose(failed)
  }
}

test('cloud disconnect and fault recovery: roost session', async () => {
  await runRecoverySuite('roost')
})

test('cloud disconnect and fault recovery: legacy loro session', async () => {
  await runRecoverySuite('loro')
})

async function withRoostDesktop(
  body: (d: RecoveryFixture, page: Page, send: (text: string) => Promise<void>) => Promise<void>
) {
  const d = await createRecoveryFixture()
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: true })
    await d.configure()
    await body(d, page, async (text) => {
      await page.locator(COMPOSER_SELECTOR).first().fill(text)
      await expect(page.getByTestId('composer-send')).toBeEnabled({ timeout: 15000 })
      await page.getByTestId('composer-send').click()
    })
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failed')
    throw error
  } finally {
    await d.dispose(failed)
  }
}

const countPrompts = async (d: RecoveryFixture, marker: string) =>
  (await readAcpEvents(d.acpEventLogPath)).filter(
    (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === marker
  ).length

async function readAppServerRpcMethods(dataDir: string): Promise<string[]> {
  const logsDir = join(dataDir, 'logs')
  if (!existsSync(logsDir)) return []
  const entries = await readdir(logsDir).catch(() => [])
  const methods: string[] = []
  for (const name of entries) {
    if (!/app-server.*\.log$/i.test(name) && !name.endsWith('.log') && !name.endsWith('.jsonl')) {
      continue
    }
    const content = await readFile(join(logsDir, name), 'utf8').catch(() => '')
    for (const line of content.split('\n')) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line) as {
          message?: unknown
          target?: unknown
          method?: unknown
          fields?: { method?: unknown }
        }
        const isCompleted =
          (record.message === 'rpc completed' &&
            record.target === 'lody_app_server::router_dispatch') ||
          (record.message === 'slow rpc completed' &&
            record.target === 'lody_app_server::diagnostics')
        if (!isCompleted) continue
        const method =
          typeof record.method === 'string'
            ? record.method
            : typeof record.fields?.method === 'string'
              ? record.fields.method
              : undefined
        if (method) methods.push(method)
      } catch {
        // Ignore non-JSON log lines.
      }
    }
  }
  return methods
}

test('approvals in a conversation created this run survive a disconnect and reach the agent', () =>
  withRoostDesktop(async (d, page, send) => {
    const view = page.locator('[data-conversation-scroll-engine]')
    await send('[MARK:seed]')
    await expect(view.getByText('Echo: [MARK:seed]').first()).toBeVisible({ timeout: 30000 })
    for (const [marker, name, outcome] of [
      ['allow', /^Allow/iu, 'allow-once'],
      ['reject', /^(Reject|Deny)/iu, 'reject-once']
    ] as const) {
      await send(`[SCRIPTED:PERMISSION:Approve edit] [MARK:${marker}]`)
      const button = page.getByRole('button', { name }).first()
      await expect(button).toBeVisible({ timeout: 25000 })
      d.proxy.setOffline(true)
      await page.waitForTimeout(7000)
      d.proxy.setOffline(false)
      await expect(button).toBeVisible({ timeout: 15000 })
      await button.click()
      await expect(button).toBeHidden({ timeout: 10000 })
      await expect
        .poll(
          async () =>
            (await readAcpEvents(d.acpEventLogPath)).find(
              (e) => e.event === 'permission-outcome' && e.marker === marker
            )?.outcome,
          { timeout: 15000 }
        )
        .toBe(outcome)
      await expect(page.getByTestId('composer-stop')).toHaveCount(0, { timeout: 20000 })
    }
  }))

for (const cut of ['before', 'during'] as const) {
  test(`a new conversation started ${cut} a disconnect is delivered exactly once`, () =>
    withRoostDesktop(async (d, page, send) => {
      if (cut === 'before') d.proxy.setOffline(true)
      await send('[MARK:new-offline]')
      d.proxy.setOffline(true)
      await page.waitForTimeout(6000)
      d.proxy.setOffline(false)
      await expect.poll(() => countPrompts(d, 'new-offline'), { timeout: 60000 }).toBe(1)
      await expect(
        page
          .locator('[data-conversation-scroll-engine]')
          .getByText('Echo: [MARK:new-offline]')
          .first()
      ).toBeVisible({ timeout: 20000 })
      await expect
        .poll(
          async () =>
            (await readAppServerRpcMethods(d.dataDir)).filter((m) => m === 'input/submit').length,
          {
            timeout: 15000
          }
        )
        .toBeGreaterThanOrEqual(1)
      const submitsAfterFirst = (await readAppServerRpcMethods(d.dataDir)).filter(
        (m) => m === 'input/submit'
      ).length
      // Verify a subsequent turn on the existing role-less session also stays on canonical input/submit.
      await send('[MARK:followup-roleless]')
      await expect.poll(() => countPrompts(d, 'followup-roleless'), { timeout: 60000 }).toBe(1)
      await expect
        .poll(
          async () =>
            (await readAppServerRpcMethods(d.dataDir)).filter((m) => m === 'input/submit').length,
          {
            timeout: 15000
          }
        )
        .toBeGreaterThan(submitsAfterFirst)
      await page.waitForTimeout(5000)
      expect(await countPrompts(d, 'new-offline')).toBe(1)
      expect(await countPrompts(d, 'followup-roleless')).toBe(1)
    }))
}

test('transient visibility outage on cold start recovers automatically without latching native_doc_read_denied', async () => {
  const d = await createRecoveryFixture()
  let failed = false
  try {
    d.proxy.setBlockVisibility(true)
    const page = await d.signInAndOpenWorkspace({ roost: true })
    await d.configure()
    const marker = `vis-outage-${randomUUID().slice(0, 8)}`
    await page.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${marker}]`)
    await expect(page.getByTestId('composer-send')).toBeEnabled({ timeout: 15000 })
    await page.getByTestId('composer-send').click()

    await expect
      .poll(() => d.proxy.getBlockedVisibilityHits(), { timeout: 25000 })
      .toBeGreaterThan(0)
    // While visibility cannot be verified, execution and reads stay fail-closed
    // without latching terminal native_doc_read_denied.
    expect(await countPrompts(d, marker)).toBe(0)

    const bodyWhileBlocked = await page
      .locator('body')
      .innerText()
      .catch(() => '')
    expect(bodyWhileBlocked).not.toContain('native_doc_read_denied')
    const consoleDenied = d.consoleLines.filter((line) => line.includes('native_doc_read_denied'))
    expect(consoleDenied).toEqual([])

    d.proxy.setBlockVisibility(false)
    await expect.poll(() => countPrompts(d, marker), { timeout: 35000 }).toBe(1)
    await expect(
      page.locator('[data-conversation-scroll-engine]').getByText(`Echo: [MARK:${marker}]`).first()
    ).toBeVisible({ timeout: 35000 })
    expect(await countPrompts(d, marker)).toBe(1)
    expect(d.consoleLines.filter((line) => line.includes('native_doc_read_denied'))).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-visibility-outage')
    throw error
  } finally {
    await d.dispose(failed)
  }
})
