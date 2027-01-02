import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  test,
  expect,
  _electron,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import { getCaseRng, resolveLocalCliHostEnv } from './lib/host-endpoint.mts'

const electronDir = resolve(__dirname, '..')
const repoRoot = resolve(electronDir, '../..')
const nextMainEntry = join(electronDir, 'out/main/index.js')
const nextExecutablePath = require('electron') as string

const stableRoot = resolve(
  process.env.LODY_STABLE_WORKTREE_DIR?.trim() || '/tmp/lody-stable-main-wt'
)
const stableCliEntry = join(stableRoot, 'apps/cli/dist-dev/index.js')
const stableElectronDir = join(stableRoot, 'apps/electron')
const stableMainEntry = join(stableElectronDir, 'out/main/index.js')
const stablePkgJson = join(stableElectronDir, 'package.json')
const stableExecutablePath = existsSync(stablePkgJson)
  ? (createRequire(stablePkgJson)('electron') as string)
  : nextExecutablePath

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
  'warn,lody_diagnostics::pipeline=debug,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

type SessionFormat = 'roost' | 'loro'
type DesktopFlavor = 'next' | 'stable'

const LOG_ANOMALY_RE =
  /corrupt|checksum mismatch|invalid utf-?8|json parse|unexpected token|failed to parse|deserializ\w* error|decode error|syntaxerror|panic|fatal/i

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

function makeSolidPng(r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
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

async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${getCaseRng(test.info()).uuid()}.tmp`
  await writeFile(tmp, content, 'utf8')
  const { rename } = await import('node:fs/promises')
  await rename(tmp, path)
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

async function readAllLogs(dataDir: string, consoleLogPath?: string): Promise<string[]> {
  const lines: string[] = []
  const logsDir = join(dataDir, 'logs')
  if (existsSync(logsDir)) {
    const files = (await readdir(logsDir)).sort()
    for (const file of files) {
      if (!/\.(log|jsonl|txt)$/i.test(file)) continue
      const content = await readFile(join(logsDir, file), 'utf8').catch(() => '')
      for (const line of content.split('\n')) {
        if (line.trim()) lines.push(`[${file}] ${line}`)
      }
    }
  }
  if (consoleLogPath && existsSync(consoleLogPath)) {
    const content = await readFile(consoleLogPath, 'utf8').catch(() => '')
    for (const line of content.split('\n')) {
      if (line.trim()) lines.push(`[console] ${line}`)
    }
  }
  return lines
}

function summarizeLogAnomalies(label: string, lines: string[]): string[] {
  const hits = lines.filter((line) => LOG_ANOMALY_RE.test(line))
  if (hits.length > 0) {
    console.log(`[interop:log-anomalies:${label}] count=${hits.length}`)
    for (const sample of hits.slice(0, 10)) {
      console.log(`  ${sample.slice(0, 260)}`)
    }
  }
  return hits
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
        // Fall through.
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

async function readComposerText(page: Page): Promise<string> {
  const composer = page.locator(COMPOSER_SELECTOR).first()
  return composer.evaluate((el) => {
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value
    return el.textContent ?? ''
  })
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
    { timeout: 60000 }
  )
}

interface SelfhostContext {
  readonly server: Awaited<
    ReturnType<
      typeof import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts').startMobileSelfhostServer
    >
  >
  readonly url: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly email: string
  readonly password: string
  readonly userId: string
  readonly acpEventLogPath: string
  readonly projectDir: string
  close(): Promise<void>
}

async function startSharedSelfhost(
  opts: { startDaemon?: boolean; daemonTarget?: 'rust' | 'node' } = {}
): Promise<SelfhostContext> {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: opts.startDaemon ?? false,
    daemonTarget: opts.daemonTarget ?? 'rust',
    daemonNodeEntry: opts.daemonTarget === 'node' ? stableCliEntry : undefined,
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

interface DesktopClient {
  readonly flavor: DesktopFlavor
  readonly tmpRoot: string
  readonly dataDir: string
  readonly profileDir: string
  readonly consoleLogPath: string
  readonly pageErrors: string[]
  readonly reactErrors: string[]
  readonly label: string
  app?: ElectronApplication
  page?: Page
  launch(): Promise<Page>
  restartIntoWorkspace(options?: { roost?: boolean }): Promise<Page>
  invokeOn<T = unknown>(page: Page, channel: string, ...args: unknown[]): Promise<T>
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  bridgeOn<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(page: Page, options?: { roost?: boolean; behavior?: 'queue' | 'guide' }): Promise<void>
  signInAndOpenWorkspace(options?: { roost?: boolean }): Promise<Page>
  configureLocalAgent(options?: { acpEventLogPath?: string }): Promise<{ projectName: string }>
  saveFailureArtifacts(prefix: string): Promise<void>
  dispose(failed: boolean): Promise<void>
}

async function createDesktopClient(
  ctx: SelfhostContext,
  flavor: DesktopFlavor,
  label: string
): Promise<DesktopClient> {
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

  const client: DesktopClient = {
    flavor,
    tmpRoot,
    dataDir,
    profileDir,
    consoleLogPath,
    pageErrors: [],
    reactErrors: [],
    label,
    async launch() {
      const env = box.env({
        HOME: homeDir,
        XDG_STATE_HOME: xdgStateDir,
        LODY_PLATFORM: 'cloud',
        LODY_E2E: '1',
        LODY_E2E_SHOW_WINDOW: '1',
        ...resolveLocalCliHostEnv(),
        LODY_E2E_SELFHOST_URL: ctx.url,
        LODY_E2EE_DEV_CUSTODY: '1',
        LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
        LODY_ELECTRON_USER_DATA_DIR: profileDir,
        LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
        LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
        LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
        ...(flavor === 'next'
          ? {
              LODY_DESKTOP_APP_SERVER: '1',
              LODY_CLI_RUNTIME: 'rust-strict',
              LODY_APP_SERVER_BIN: appServerBin,
              LODY_RUST_CLI_BIN: rustCliBin,
              LODY_PARITY_RUST_BIN: rustCliBin,
              RUST_LOG: RUST_LOG_FILTER
            }
          : {
              LODY_CLI_RUNTIME: 'node'
            })
      })
      delete env.LODY_NEXT
      if (flavor === 'stable') {
        delete env.LODY_DESKTOP_APP_SERVER
        delete env.LODY_APP_SERVER_BIN
        delete env.LODY_RUST_CLI_BIN
        delete env.LODY_PARITY_RUST_BIN
      }

      const app = await _electron.launch({
        executablePath: flavor === 'next' ? nextExecutablePath : stableExecutablePath,
        cwd: flavor === 'next' ? electronDir : stableElectronDir,
        env,
        args: [
          ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
            ? ['--no-sandbox', '--disable-dev-shm-usage']
            : []),
          flavor === 'next' ? nextMainEntry : stableMainEntry,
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
        client.pageErrors.push(`[${label}] ${err.error().message}`)
      })
      electronCtx.on('console', (msg) => {
        const text = msg.text()
        if (
          msg.type() === 'error' &&
          /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
        ) {
          client.reactErrors.push(`[${label}] ${text}`)
        }
        void appendFile(consoleLogPath, `[${label}][${msg.type()}] ${text}\n`)
      })

      const page = await app.firstWindow({ timeout: 60000 })
      client.page = page
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
      if (flavor === 'next') {
        await expect
          .poll(() => client.invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
          .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
      }
      return page
    },
    async restartIntoWorkspace(options = {}) {
      if (client.app) {
        await closeDesktopApp(client.app)
        client.app = undefined
      }
      const page = await client.launch()
      if (options.roost !== undefined) {
        await client.presetPage(page, { roost: options.roost, behavior: 'queue' })
      }
      await waitForRuntimeReady(page)
      await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await expect
        .poll(() => client.bridge('getState'), { timeout: 60000 })
        .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async invokeOn<T = unknown>(page: Page, ipcChannel: string, ...args: unknown[]): Promise<T> {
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
    invoke<T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T> {
      return client.invokeOn(client.page!, ipcChannel, ...args)
    },
    async bridgeOn<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T> {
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
    bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
      return client.bridgeOn(client.page!, method, ...args)
    },
    async presetPage(page: Page, options = {}) {
      await page.evaluate(
        ({ roost, behavior }) => {
          localStorage.setItem('lody-language', JSON.stringify('en'))
          localStorage.setItem('lody-developer-mode-enabled', 'true')
          localStorage.setItem('lody-roost-history-enabled', roost ? 'true' : 'false')
          if (behavior) {
            localStorage.setItem('lody-queued-message-behavior', JSON.stringify(behavior))
          }
        },
        { roost: options.roost ?? true, behavior: options.behavior }
      )
      await page.reload()
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    },
    async signInAndOpenWorkspace(options = {}) {
      const page = await client.launch()
      const login = await client.invoke<{ data?: { user?: { id?: string } } }>(
        'auth.signInWithDevEmailPassword',
        { email: ctx.email, password: ctx.password, rememberMe: true }
      )
      expect(login.data?.user?.id).toBe(ctx.userId)
      await client.invoke('auth.setActive', { organizationId: ctx.workspaceId })
      await client.presetPage(page, { roost: options.roost ?? true, behavior: 'queue' })
      await waitForRuntimeReady(page)
      await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await expect
        .poll(() => client.bridge('getState'), { timeout: 60000 })
        .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async configureLocalAgent(options = {}) {
      const page = client.page!
      await expect.poll(() => client.bridge('isAgentStoreReady'), { timeout: 30000 }).toBe(true)
      const project = await client.bridge<{ name: string }>('addLocalProject', ctx.projectDir)
      await client.bridge('seedCustomAgent', {
        name: `Scripted ACP (${flavor})`,
        command: scriptedAcpBin,
        args: ['--event-log', options.acpEventLogPath ?? ctx.acpEventLogPath]
      })
      await selectProject(page, project.name)
      return { projectName: project.name }
    },
    async saveFailureArtifacts(prefix: string) {
      for (const [index, win] of (client.app?.windows() ?? []).entries()) {
        const shotPath = test.info().outputPath(`${prefix}-${label}-${index}.png`)
        await win
          .screenshot({ path: shotPath, timeout: 5000 })
          .then(() =>
            test.info().attach(`${prefix}-${label}-${index}.png`, {
              path: shotPath,
              contentType: 'image/png'
            })
          )
          .catch(() => undefined)
      }
      if (existsSync(join(dataDir, 'logs'))) {
        await cp(join(dataDir, 'logs'), test.info().outputPath(`logs-${label}`), {
          recursive: true
        }).catch(() => undefined)
      }
      if (existsSync(consoleLogPath)) {
        await cp(consoleLogPath, test.info().outputPath(`console-${label}.log`)).catch(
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
        console.log(`[interop:${label}] preserved temp root:`, tmpRoot)
      } else {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
  return client
}

async function selectProject(page: Page, projectName: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const pick = page.getByRole('button', { name: 'Select a project' })
        if (await pick.isVisible().catch(() => false)) {
          await pick.click()
          await page.getByPlaceholder('Search projects').fill(projectName)
          const item = page.getByText(projectName, { exact: true }).first()
          if (await item.isVisible({ timeout: 2000 }).catch(() => false)) {
            await item.click()
            return true
          }
          await page.keyboard.press('Escape')
          return false
        }
        return page.getByRole('button', { name: projectName, exact: true }).isVisible()
      },
      { timeout: 40000, intervals: [500, 1000] }
    )
    .toBe(true)
}

async function navigateToSession(
  page: Page,
  client: DesktopClient,
  workspaceSlug: string,
  sessionId: string
): Promise<void> {
  await client.bridgeOn(page, 'navigate', `/${workspaceSlug}/sessions/${sessionId}`)
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 35000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 25000 })
}

async function createSessionOfFormat(
  client: DesktopClient,
  ctx: SelfhostContext,
  format: SessionFormat,
  projectName: string,
  label: string,
  options: { allowMcpReminderEcho?: boolean } = {}
): Promise<{ sessionId: string; seedToken: string }> {
  const page = client.page!
  await client.presetPage(page, { roost: format === 'roost', behavior: 'queue' })
  await waitForRuntimeReady(page)
  await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
  await expect
    .poll(() => client.bridge('getState'), { timeout: 60000 })
    .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
  await selectProject(page, projectName)

  const composer = page.locator(COMPOSER_SELECTOR).first()
  const sendButton = page.getByTestId('composer-send')
  const seedToken = `${format}-${label}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
  await composer.fill(`[MARK:${seedToken}]`)
  await expect(sendButton).toBeEnabled({ timeout: 15000 })
  await sendButton.click()

  await expect
    .poll(() => routePath(page), { timeout: 35000 })
    .toMatch(new RegExp(`^/${ctx.workspaceSlug}/sessions/[^/]+$`, 'u'))
  const sessionId = routePath(page).split('/').at(-1)!
  const viewport = page.locator('[data-conversation-scroll-engine]')
  if (options.allowMcpReminderEcho) {
    await expect(viewport.getByText(seedToken, { exact: false }).first()).toBeVisible({
      timeout: 35000
    })
    await expect(viewport.getByText('Echo:', { exact: false }).first()).toBeVisible({
      timeout: 35000
    })
  } else {
    await expect(
      viewport.getByText(`Echo: [MARK:${seedToken}]`, { exact: false }).first()
    ).toBeVisible({ timeout: 35000 })
  }
  return { sessionId, seedToken }
}

async function readAttachmentJsonFromViewport(
  page: Page,
  marker: string
): Promise<{
  images: number
  imageDigests: Array<{ byteLen: number; sha256: string }>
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
      { timeout: 45000, intervals: [150, 300, 500] }
    )
    .toBe(true)
  return parsed as unknown as {
    images: number
    imageDigests: Array<{ byteLen: number; sha256: string }>
    fileDigests: Array<{ name: string; exists: boolean; byteLen: number; sha256: string }>
  }
}

async function collectOrderedMarkers(page: Page, pattern: string): Promise<string[]> {
  const viewport = page.locator('[data-conversation-scroll-engine]').first()
  const box = await viewport.boundingBox()
  if (!box) return []
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

  const scrollInfo = () =>
    viewport.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight
    }))

  let prevTop = -1
  for (let i = 0; i < 40; i += 1) {
    const info = await scrollInfo()
    if (info.scrollTop <= 2 || info.scrollTop === prevTop) break
    prevTop = info.scrollTop
    await page.mouse.wheel(0, -Math.max(800, info.clientHeight * 2))
    await page.waitForTimeout(80)
  }

  const seen: string[] = []
  const seenSet = new Set<string>()
  const collectMounted = async () => {
    const found = await viewport.evaluate((el, source) => {
      const re = new RegExp(source, 'gu')
      return [...(el.textContent ?? '').matchAll(re)].map((m) => m[1]!)
    }, pattern)
    for (const marker of found) {
      if (!seenSet.has(marker)) {
        seenSet.add(marker)
        seen.push(marker)
      }
    }
  }

  prevTop = -1
  for (let i = 0; i < 60; i += 1) {
    await collectMounted()
    const info = await scrollInfo()
    if (info.scrollTop + info.clientHeight >= info.scrollHeight - 2 || info.scrollTop === prevTop) {
      break
    }
    prevTop = info.scrollTop
    await page.mouse.wheel(0, Math.max(250, Math.floor(info.clientHeight * 0.6)))
    await page.waitForTimeout(80)
  }
  await collectMounted()
  return seen
}

async function verifyApprovalsAndAskUser(
  page: Page,
  ctx: SelfhostContext,
  format: SessionFormat,
  prefix: string
): Promise<void> {
  const composer = page.locator(COMPOSER_SELECTOR).first()
  const sendButton = page.getByTestId('composer-send')
  const stopButton = page.getByTestId('composer-stop')
  const viewport = page.locator('[data-conversation-scroll-engine]')

  // Allow
  const allowMarker = `${prefix}-allow-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
  await composer.fill(`[SCRIPTED:PERMISSION:Approve edit] [MARK:${allowMarker}]`)
  await expect(sendButton).toBeEnabled({ timeout: 15000 })
  await sendButton.click()
  const allowBtn = page.getByRole('button', { name: /^Allow/iu }).first()
  await expect(allowBtn).toBeVisible({ timeout: 30000 })
  await allowBtn.click()
  await expect(allowBtn).toBeHidden({ timeout: 15000 })
  await expect
    .poll(
      async () =>
        (await readAcpEvents(ctx.acpEventLogPath)).filter(
          (e) => e.event === 'permission-outcome' && e.marker === allowMarker
        ),
      { timeout: 20000 }
    )
    .toHaveLength(1)
  expect(
    (await readAcpEvents(ctx.acpEventLogPath)).find(
      (e) => e.event === 'permission-outcome' && e.marker === allowMarker
    )?.outcome
  ).toBe('allow-once')
  await expect(stopButton).toHaveCount(0, { timeout: 25000 })

  // Reject
  const rejectMarker = `${prefix}-reject-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
  await composer.fill(`[SCRIPTED:PERMISSION:Reject edit] [MARK:${rejectMarker}]`)
  await expect(sendButton).toBeEnabled({ timeout: 15000 })
  await sendButton.click()
  const rejectBtn = page.getByRole('button', { name: /^(Reject|Deny|拒绝)/iu }).first()
  await expect(rejectBtn).toBeVisible({ timeout: 30000 })
  await rejectBtn.click()
  await expect(rejectBtn).toBeHidden({ timeout: 15000 })
  await expect
    .poll(
      async () =>
        (await readAcpEvents(ctx.acpEventLogPath)).filter(
          (e) => e.event === 'permission-outcome' && e.marker === rejectMarker
        ),
      { timeout: 20000 }
    )
    .toHaveLength(1)
  expect(
    (await readAcpEvents(ctx.acpEventLogPath)).find(
      (e) => e.event === 'permission-outcome' && e.marker === rejectMarker
    )?.outcome
  ).toBe('reject-once')
  await expect(stopButton).toHaveCount(0, { timeout: 25000 })

  // AskUserQuestion
  const askMarker = `${prefix}-ask-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
  await composer.fill(`[SCRIPTED:ASK_USER:Deploy where?] [MARK:${askMarker}]`)
  await expect(sendButton).toBeEnabled({ timeout: 15000 })
  await sendButton.click()
  const stagingOption = page.getByRole('button', { name: /Staging/iu }).first()
  await expect(stagingOption).toBeVisible({ timeout: 30000 })
  await stagingOption.click()
  const submitAnswerBtn = page
    .getByRole('button', { name: /^(Submit|Confirm|提交|确定)/iu })
    .first()
  if (await submitAnswerBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
    await submitAnswerBtn.click()
  }
  await expect
    .poll(
      async () =>
        (await readAcpEvents(ctx.acpEventLogPath)).filter(
          (e) => e.event === 'permission-outcome' && e.marker === askMarker
        ),
      { timeout: 20000 }
    )
    .toHaveLength(1)
  expect(
    (await readAcpEvents(ctx.acpEventLogPath)).find(
      (e) => e.event === 'permission-outcome' && e.marker === askMarker
    )?.outcome
  ).toBe('answer')
  await expect(viewport.getByText('ASK_USER_OUTCOME:answer', { exact: false }).first()).toBeVisible(
    { timeout: 20000 }
  )
  await expect(viewport.getByText('Staging', { exact: false }).first()).toBeVisible({
    timeout: 20000
  })
  await expect(stopButton).toHaveCount(0, { timeout: 25000 })
}

// =========================================================================
// 1. Next Desktop -> Stable Node CLI Machine (roost & loro)
// =========================================================================
for (const format of ['roost', 'loro'] as const) {
  test(`Next desktop -> Stable Node CLI (${format}): stream, stop, queue/edit, attachments, approval, offline recovery`, async () => {
    test.skip(!existsSync(stableCliEntry), `Stable Node CLI missing at ${stableCliEntry}`)
    const ctx = await startSharedSelfhost({ startDaemon: true, daemonTarget: 'node' })
    const d = await createDesktopClient(ctx, 'next', `next-to-node-${format}`)
    let failed = false
    try {
      const page = await d.signInAndOpenWorkspace({ roost: format === 'roost' })
      await expect.poll(() => d.bridge('isAgentStoreReady'), { timeout: 30000 }).toBe(true)

      const remoteProjectName = ctx.projectDir.split('/').at(-1)!
      await selectProject(page, remoteProjectName)

      const composer = page.locator(COMPOSER_SELECTOR).first()
      const sendButton = page.getByTestId('composer-send')
      const stopButton = page.getByTestId('composer-stop')
      const viewport = page.locator('[data-conversation-scroll-engine]')

      // 1a. Send + streaming reply on Stable Node CLI.
      // Note: Stable Node CLI appends LODY_MCP_TOOLS_REMINDER on the first ACP turn,
      // so scripted-acp's `Echo: <last line>` echoes the reminder line on turn 1 while
      // its structured event log still records the exact `[MARK:...]` token.
      const streamToken = `sn-stream-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await composer.fill(`[MARK:${streamToken}]`)
      await expect(sendButton).toBeEnabled({ timeout: 15000 })
      await sendButton.click()
      await expect
        .poll(() => routePath(page), { timeout: 35000 })
        .toMatch(new RegExp(`^/${ctx.workspaceSlug}/sessions/[^/]+$`, 'u'))
      const sessionId = routePath(page).split('/').at(-1)!
      await expect
        .poll(
          async () =>
            (await readAcpEvents(ctx.acpEventLogPath)).filter(
              (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === streamToken
            ).length,
          { timeout: 40000 }
        )
        .toBe(1)
      await expect(viewport.getByText(streamToken, { exact: false }).first()).toBeVisible({
        timeout: 20000
      })
      await expect(viewport.getByText('Echo:', { exact: false }).first()).toBeVisible({
        timeout: 20000
      })
      await expect(stopButton).toBeHidden({ timeout: 20000 })

      // 1b. Hold + Stop.
      const holdBarrier = join(d.tmpRoot, `sn-hold-${format}-${getCaseRng(test.info()).uuid()}`)
      const holdToken = `sn-hold-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await composer.fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
      await sendButton.click()
      await expect
        .poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 35000 })
        .toBe(true)
      await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
        timeout: 25000
      })
      await expect(stopButton).toBeVisible({ timeout: 15000 })
      await stopButton.click()
      await expect
        .poll(
          async () =>
            (await readAcpEvents(ctx.acpEventLogPath)).some(
              (ev) =>
                ev.event === 'prompt-end' &&
                ev.marker === holdToken &&
                ev.stop_reason === 'cancelled'
            ),
          { timeout: 25000 }
        )
        .toBe(true)
      await expect(stopButton).toBeHidden({ timeout: 20000 })

      // 1c. Queue + Edit queue -> only edited message executes, exactly once.
      const qHoldBarrier = join(d.tmpRoot, `sn-qhold-${format}-${getCaseRng(test.info()).uuid()}`)
      const qHoldToken = `sn-qhold-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      const qOrigToken = `sn-qorig-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      const qEditToken = `sn-qedit-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      const queueRows = page.locator('[data-message-queue-row]')
      await composer.fill(`[MARK:${qHoldToken}] [SCRIPTED:HOLD:${qHoldBarrier}]`)
      await sendButton.click()
      await expect
        .poll(() => existsSync(join(qHoldBarrier, 'entered')), { timeout: 35000 })
        .toBe(true)
      await composer.fill(`[MARK:${qOrigToken}]`)
      await sendButton.click()
      const qRow = queueRows.filter({ hasText: qOrigToken })
      await expect(qRow).toBeVisible({ timeout: 25000 })
      await qRow.getByRole('button', { name: /^(More|更多)$/u }).click()
      await page.getByRole('menuitem', { name: /^(Edit|编辑)$/u }).click()
      await expect(page.getByTestId('composer-queue-edit-save')).toBeVisible({ timeout: 10000 })
      await composer.fill(`[MARK:${qEditToken}]`)
      await page.getByTestId('composer-queue-edit-save').click()
      await expect(queueRows.filter({ hasText: qEditToken })).toBeVisible({ timeout: 20000 })
      await expect(queueRows.filter({ hasText: qOrigToken })).toHaveCount(0)
      await writeAtomic(join(qHoldBarrier, 'release'), 'go\n')
      await expect(
        viewport.getByText(`Echo: [MARK:${qEditToken}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 40000 })
      const evAfterQueue = await readAcpEvents(ctx.acpEventLogPath)
      expect(
        evAfterQueue.filter(
          (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === qEditToken
        )
      ).toHaveLength(1)
      expect(
        evAfterQueue.filter(
          (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === qOrigToken
        )
      ).toHaveLength(0)

      // 1d. Attachments (PNG + text) verify exact SHA-256.
      const pngBytes = makeSolidPng(0x22, 0x77, 0xcc)
      const pngSha = sha256Hex(pngBytes)
      const pngPath = join(d.tmpRoot, `sn-${format}.png`)
      const txtBytes = Buffer.from(
        `stable node file ${format} ${getCaseRng(test.info()).uuid()}\n`,
        'utf8'
      )
      const txtSha = sha256Hex(txtBytes)
      const txtPath = join(d.tmpRoot, `sn-${format}.txt`)
      await writeFile(pngPath, pngBytes)
      await writeFile(txtPath, txtBytes)
      const attMarker = `sn-att-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await page.locator('input[type="file"][multiple]').first().setInputFiles([pngPath, txtPath])
      await composer.fill(`[MARK:${attMarker}] [SCRIPTED:INSPECT_ATTACHMENTS]`)
      await expect(sendButton).toBeEnabled({ timeout: 20000 })
      await sendButton.click()
      const attInfo = await readAttachmentJsonFromViewport(page, attMarker)
      expect(attInfo.images).toBe(1)
      expect(attInfo.imageDigests[0]).toMatchObject({ byteLen: pngBytes.length, sha256: pngSha })
      const txtDigest = attInfo.fileDigests.find((f) => f.name === `sn-${format}.txt`)
      expect(txtDigest).toMatchObject({
        name: `sn-${format}.txt`,
        exists: true,
        byteLen: txtBytes.length,
        sha256: txtSha
      })

      // 1e. Permission approvals (Allow, Reject) and AskUserQuestion (single-effect).
      await verifyApprovalsAndAskUser(page, ctx, format, 'sn')

      // 1f. Remote Stable Node CLI offline -> send -> restart -> delivered exactly once.
      await ctx.server.stopDaemon!()
      const offlineToken = `sn-offline-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await page.waitForTimeout(1000)
      await composer.fill(`[MARK:${offlineToken}]`)
      await expect(sendButton).toBeEnabled({ timeout: 15000 })
      await sendButton.click()
      await expect(viewport.getByText(offlineToken, { exact: false }).first()).toBeVisible({
        timeout: 20000
      })
      expect(
        await viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).count()
      ).toBe(0)

      const restartAt = Date.now()
      await ctx.server.restartDaemon!()
      let deliveredAfterMs: number | null = null
      await expect
        .poll(
          async () => {
            const count = (await readAcpEvents(ctx.acpEventLogPath)).filter(
              (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === offlineToken
            ).length
            if (count > 0 && deliveredAfterMs === null) {
              deliveredAfterMs = Date.now() - restartAt
            }
            return count
          },
          { timeout: 120000, intervals: [500, 1000, 2000] }
        )
        .toBe(1)
      await expect
        .poll(
          async () =>
            (await readAcpEvents(ctx.acpEventLogPath)).some(
              (e) => e.event === 'prompt-end' && e.marker === offlineToken
            ),
          { timeout: 35000 }
        )
        .toBe(true)
      await expect(
        viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 35000 })
      await expect(stopButton).toBeHidden({ timeout: 20000 })
      console.log(
        `[interop:next->node:${format}] sessionId=${sessionId} offlineDeliveredAfterMs=${deliveredAfterMs}`
      )

      const nextAnomalies = summarizeLogAnomalies(
        `next-${format}`,
        await readAllLogs(d.dataDir, d.consoleLogPath)
      )
      const nodeAnomalies = summarizeLogAnomalies(
        `node-cli-${format}`,
        await readAllLogs(ctx.server.dataDir)
      )
      expect(d.pageErrors).toEqual([])
      expect(d.reactErrors).toEqual([])
      expect(nextAnomalies).toEqual([])
      expect(nodeAnomalies).toEqual([])
    } catch (error) {
      failed = true
      await d.saveFailureArtifacts(`failure-next-to-node-${format}`)
      if (existsSync(join(ctx.server.dataDir, 'logs'))) {
        await cp(
          join(ctx.server.dataDir, 'logs'),
          test.info().outputPath(`node-cli-logs-${format}`),
          { recursive: true }
        ).catch(() => undefined)
      }
      throw error
    } finally {
      await d.dispose(failed)
      await ctx.close()
    }
  })
}

// =========================================================================
// 2. Stable Desktop <-> Next Desktop on the SAME session (roost & loro)
// =========================================================================
for (const format of ['roost', 'loro'] as const) {
  test(`Stable desktop <-> Next desktop (${format}): bidirectional send, rename, pin, unread/read, archive/restore, concurrent send`, async () => {
    test.skip(!existsSync(stableMainEntry), `Stable Desktop missing at ${stableMainEntry}`)
    const ctx = await startSharedSelfhost()
    const nextDesk = await createDesktopClient(ctx, 'next', `next-dual-${format}`)
    const stableDesk = await createDesktopClient(ctx, 'stable', `stable-dual-${format}`)
    let failed = false
    try {
      const pageN = await nextDesk.signInAndOpenWorkspace({ roost: format === 'roost' })
      const { projectName } = await nextDesk.configureLocalAgent()
      const { sessionId } = await createSessionOfFormat(nextDesk, ctx, format, projectName, 'dual')
      if (format === 'loro') {
        await nextDesk.presetPage(pageN, { roost: true, behavior: 'queue' })
        await waitForRuntimeReady(pageN)
      }
      await navigateToSession(pageN, nextDesk, ctx.workspaceSlug, sessionId)

      const pageS = await stableDesk.signInAndOpenWorkspace({ roost: format === 'roost' })
      const rowN = () => pageN.locator(`[data-sidebar-session-id="${sessionId}"]`).first()
      const rowS = () => pageS.locator(`[data-sidebar-session-id="${sessionId}"]`).first()
      await expect(rowS()).toBeVisible({ timeout: 35000 })
      await navigateToSession(pageS, stableDesk, ctx.workspaceSlug, sessionId)

      // Next sends -> Stable sees reply live.
      const nToS = `n2s-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await pageN.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${nToS}]`)
      await pageN.getByTestId('composer-send').click()
      await expect(
        pageS
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${nToS}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 35000 })

      // Stable sends -> Next sees reply live.
      const sToN = `s2n-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await pageS.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${sToN}]`)
      await pageS.getByTestId('composer-send').click()
      await expect(
        pageN
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${sToN}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 35000 })

      // Rename from Next -> visible on Stable.
      const renamedByNext = `N-Renamed ${format} ${getCaseRng(test.info()).uuid().slice(0, 6)}`
      await rowN().click({ button: 'right' })
      await pageN
        .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
        .first()
        .click()
      await pageN.getByRole('dialog').last().locator('textarea, input').first().fill(renamedByNext)
      await pageN
        .getByRole('dialog')
        .last()
        .getByRole('button', { name: /^(Save|保存)$/u })
        .first()
        .click()
      await expect(rowS().getByText(renamedByNext)).toBeVisible({ timeout: 25000 })

      // Rename from Stable -> visible on Next.
      const renamedByStable = `S-Renamed ${format} ${getCaseRng(test.info()).uuid().slice(0, 6)}`
      await rowS().click({ button: 'right' })
      await pageS
        .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
        .first()
        .click()
      await pageS
        .getByRole('dialog')
        .last()
        .locator('textarea, input')
        .first()
        .fill(renamedByStable)
      await pageS
        .getByRole('dialog')
        .last()
        .getByRole('button', { name: /^(Save|保存)$/u })
        .first()
        .click()
      await expect(rowN().getByText(renamedByStable)).toBeVisible({ timeout: 25000 })

      // Pin from Next -> Stable sees Unpin Session.
      await rowN().click({ button: 'right' })
      await pageN
        .getByRole('menuitem', { name: /^(Pin Session|置顶会话)$/u })
        .first()
        .click()
      await expect
        .poll(
          async () => {
            await rowS().click({ button: 'right' })
            const visible = await pageS
              .getByRole('menuitem', { name: /^(Unpin Session|取消置顶)$/u })
              .first()
              .isVisible()
              .catch(() => false)
            await pageS.keyboard.press('Escape')
            return visible
          },
          { timeout: 25000, intervals: [500, 1000] }
        )
        .toBe(true)

      // Mark unread from Next -> visible on Stable; opening + engaging on Stable clears unread on both.
      await nextDesk.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await stableDesk.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await rowN().click({ button: 'right' })
      await pageN
        .getByRole('menuitem', { name: /^(Mark as unread|标为未读)$/u })
        .first()
        .click()
      await expect(rowN().locator('[data-session-row-indicator]')).toHaveCount(1, {
        timeout: 15000
      })
      await expect(rowS().locator('[data-session-row-indicator]')).toHaveCount(1, {
        timeout: 25000
      })
      await rowS().click({ timeout: 20000 })
      await expect(pageS).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
        timeout: 30000
      })
      await expect(pageS.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
        timeout: 35000
      })
      await pageS.locator('[data-conversation-scroll-engine]').click({ timeout: 20000 })
      await expect(rowS().locator('[data-session-row-indicator]')).toHaveCount(0, {
        timeout: 20000
      })
      await expect(rowN().locator('[data-session-row-indicator]')).toHaveCount(0, {
        timeout: 25000
      })
      await stableDesk.bridge('navigate', `/${ctx.workspaceSlug}/chat`)

      // Archive from Stable -> disappears on Next; restore from Next -> reappears on Stable.
      await rowS().click({ button: 'right' })
      await pageS
        .getByRole('menuitem', { name: /^(Archive Session|归档会话)$/u })
        .first()
        .click()
      const confirmArchiveS = pageS
        .getByRole('dialog')
        .getByRole('button', { name: /^(Archive|归档)$/u })
        .first()
      if (await confirmArchiveS.isVisible({ timeout: 2000 }).catch(() => false)) {
        await confirmArchiveS.click()
      }
      await expect(rowN()).toHaveCount(0, { timeout: 25000 })

      await nextDesk.bridge('navigate', `/${ctx.workspaceSlug}/archive`)
      await expect(pageN.getByText(renamedByStable).first()).toBeVisible({ timeout: 25000 })
      const archiveRow = pageN
        .locator('li, tr, [role="listitem"], [data-archive-row], div')
        .filter({ hasText: renamedByStable })
        .filter({ has: pageN.getByRole('button', { name: /^(Restore session|Restore|恢复)$/u }) })
        .last()
      await archiveRow
        .getByRole('button', { name: /^(Restore session|Restore|恢复)$/u })
        .first()
        .click()
      await expect(rowS().getByText(renamedByStable)).toBeVisible({ timeout: 25000 })

      // Concurrent sends (5 rounds back-to-back) -> no lost, no dup, identical order.
      await navigateToSession(pageN, nextDesk, ctx.workspaceSlug, sessionId)
      await navigateToSession(pageS, stableDesk, ctx.workspaceSlug, sessionId)
      const raceRounds = 5
      const raceTokens: Array<{ tokN: string; tokS: string }> = []
      for (let round = 0; round < raceRounds; round += 1) {
        const tokN = `race-n-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        const tokS = `race-s-${format}-r${round}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        raceTokens.push({ tokN, tokS })
        await pageN.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${tokN}]`)
        await pageS.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${tokS}]`)
        await Promise.all([
          pageN.getByTestId('composer-send').click(),
          pageS.getByTestId('composer-send').click()
        ])
      }
      await expect
        .poll(
          async () => {
            const evs = await readAcpEvents(ctx.acpEventLogPath)
            return raceTokens.flatMap(({ tokN, tokS }) => {
              const nCount = evs.filter(
                (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === tokN
              ).length
              const sCount = evs.filter(
                (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === tokS
              ).length
              return nCount === 1 && sCount === 1 ? [] : [{ tokN, nCount, tokS, sCount }]
            })
          },
          { timeout: 90000 }
        )
        .toEqual([])

      const expected = raceTokens.flatMap(({ tokN, tokS }) => [tokN, tokS]).sort()
      const pattern = `Echo: \\[MARK:(race-[ns]-${format}-r\\d+-[a-f0-9]+)\\]`
      await expect
        .poll(
          async () => {
            const ordN = await collectOrderedMarkers(pageN, pattern)
            const ordS = await collectOrderedMarkers(pageS, pattern)
            const missingN = expected.filter((m) => !ordN.includes(m))
            const missingS = expected.filter((m) => !ordS.includes(m))
            if (
              missingN.length === 0 &&
              missingS.length === 0 &&
              ordN.length === expected.length &&
              ordS.length === expected.length &&
              JSON.stringify(ordN) === JSON.stringify(ordS)
            ) {
              return 'match'
            }
            return { nLen: ordN.length, sLen: ordS.length, missingN, missingS, ordN, ordS }
          },
          { timeout: 60000 }
        )
        .toBe('match')

      const nextAnomalies = summarizeLogAnomalies(
        `next-dual-${format}`,
        await readAllLogs(nextDesk.dataDir, nextDesk.consoleLogPath)
      )
      const stableAnomalies = summarizeLogAnomalies(
        `stable-dual-${format}`,
        await readAllLogs(stableDesk.dataDir, stableDesk.consoleLogPath)
      )
      expect(nextDesk.pageErrors).toEqual([])
      expect(stableDesk.pageErrors).toEqual([])
      expect(nextDesk.reactErrors).toEqual([])
      expect(stableDesk.reactErrors).toEqual([])
      expect(nextAnomalies).toEqual([])
      expect(stableAnomalies).toEqual([])
    } catch (error) {
      failed = true
      await nextDesk.saveFailureArtifacts(`failure-dual-next-${format}`)
      await stableDesk.saveFailureArtifacts(`failure-dual-stable-${format}`)
      throw error
    } finally {
      await stableDesk.dispose(failed)
      await nextDesk.dispose(failed)
      await ctx.close()
    }
  })
}

// =========================================================================
// 3. Cross-version session creation + cold restart (roost & loro)
// =========================================================================
for (const format of ['roost', 'loro'] as const) {
  test(`Cross-version session create & cold restart (${format}): Next->Stable and Stable->Next`, async () => {
    test.skip(!existsSync(stableMainEntry), `Stable Desktop missing at ${stableMainEntry}`)
    const ctx = await startSharedSelfhost()
    const nextDesk = await createDesktopClient(ctx, 'next', `next-create-${format}`)
    const stableDesk = await createDesktopClient(ctx, 'stable', `stable-create-${format}`)
    let failed = false
    try {
      let pageN = await nextDesk.signInAndOpenWorkspace({ roost: format === 'roost' })
      const { projectName: nextProj } = await nextDesk.configureLocalAgent()
      const { sessionId: nextSid, seedToken: nextSeed } = await createSessionOfFormat(
        nextDesk,
        ctx,
        format,
        nextProj,
        'createdByNext'
      )

      let pageS = await stableDesk.signInAndOpenWorkspace({ roost: format === 'roost' })
      const { projectName: stableProj } = await stableDesk.configureLocalAgent()
      const { sessionId: stableSid, seedToken: stableSeed } = await createSessionOfFormat(
        stableDesk,
        ctx,
        format,
        stableProj,
        'createdByStable',
        { allowMcpReminderEcho: true }
      )

      // Stable opens Next-created session and continues it.
      await navigateToSession(pageS, stableDesk, ctx.workspaceSlug, nextSid)
      await expect(
        pageS
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${nextSeed}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 35000 })
      const stableCont = `cont-by-stable-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await pageS.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${stableCont}]`)
      await pageS.getByTestId('composer-send').click()
      await expect(
        pageS
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${stableCont}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 35000 })

      // Next opens Stable-created session and continues it.
      if (format === 'loro') {
        await nextDesk.presetPage(pageN, { roost: true, behavior: 'queue' })
        await waitForRuntimeReady(pageN)
      }
      await navigateToSession(pageN, nextDesk, ctx.workspaceSlug, stableSid)
      await expect(
        pageN
          .locator('[data-conversation-scroll-engine]')
          .getByText(stableSeed, { exact: false })
          .first()
      ).toBeVisible({ timeout: 35000 })
      const nextCont = `cont-by-next-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
      await pageN.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${nextCont}]`)
      await pageN.getByTestId('composer-send').click()
      await expect
        .poll(
          async () =>
            (await readAcpEvents(ctx.acpEventLogPath)).filter(
              (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === nextCont
            ).length,
          { timeout: 35000 }
        )
        .toBe(1)
      await expect(
        pageN
          .locator('[data-conversation-scroll-engine]')
          .getByText(nextCont, { exact: false })
          .first()
      ).toBeVisible({ timeout: 35000 })

      // Cold restart BOTH desktops and assert full history consistency on both sides.
      pageN = await nextDesk.restartIntoWorkspace({ roost: true })
      pageS = await stableDesk.restartIntoWorkspace({ roost: format === 'roost' })

      for (const [label, desk, page] of [
        ['next', nextDesk, pageN],
        ['stable', stableDesk, pageS]
      ] as const) {
        await navigateToSession(page, desk, ctx.workspaceSlug, nextSid)
        for (const tok of [nextSeed, stableCont]) {
          await expect(
            page
              .locator('[data-conversation-scroll-engine]')
              .getByText(`Echo: [MARK:${tok}]`, { exact: false })
              .first(),
            `${label} should see ${tok} in Next-created session ${nextSid}`
          ).toBeVisible({ timeout: 35000 })
        }

        await navigateToSession(page, desk, ctx.workspaceSlug, stableSid)
        for (const tok of [stableSeed, nextCont]) {
          await expect(
            page
              .locator('[data-conversation-scroll-engine]')
              .getByText(tok, { exact: false })
              .first(),
            `${label} should see ${tok} in Stable-created session ${stableSid}`
          ).toBeVisible({ timeout: 35000 })
        }
        await expect(
          page
            .locator('[data-conversation-scroll-engine]')
            .getByText('Echo:', { exact: false })
            .first(),
          `${label} should see assistant reply in Stable-created session ${stableSid}`
        ).toBeVisible({ timeout: 35000 })
      }

      const nextAnomalies = summarizeLogAnomalies(
        `next-create-${format}`,
        await readAllLogs(nextDesk.dataDir, nextDesk.consoleLogPath)
      )
      const stableAnomalies = summarizeLogAnomalies(
        `stable-create-${format}`,
        await readAllLogs(stableDesk.dataDir, stableDesk.consoleLogPath)
      )
      expect(nextDesk.pageErrors).toEqual([])
      expect(stableDesk.pageErrors).toEqual([])
      expect(nextDesk.reactErrors).toEqual([])
      expect(stableDesk.reactErrors).toEqual([])
      expect(nextAnomalies).toEqual([])
      expect(stableAnomalies).toEqual([])
    } catch (error) {
      failed = true
      await nextDesk.saveFailureArtifacts(`failure-create-next-${format}`)
      await stableDesk.saveFailureArtifacts(`failure-create-stable-${format}`)
      throw error
    } finally {
      await stableDesk.dispose(failed)
      await nextDesk.dispose(failed)
      await ctx.close()
    }
  })
}

// =========================================================================
// 4. Next Desktop -> Remote Rust lody approvals (Allow, Reject, AskUserQuestion)
// =========================================================================
for (const format of ['roost', 'loro'] as const) {
  test(`Next desktop -> Remote Rust lody (${format}): allow, reject, and AskUserQuestion single-effect`, async () => {
    const ctx = await startSharedSelfhost({ startDaemon: true, daemonTarget: 'rust' })
    const d = await createDesktopClient(ctx, 'next', `next-to-rust-${format}`)
    let failed = false
    try {
      const page = await d.signInAndOpenWorkspace({ roost: format === 'roost' })
      await expect.poll(() => d.bridge('isAgentStoreReady'), { timeout: 30000 }).toBe(true)
      const remoteProjectName = ctx.projectDir.split('/').at(-1)!
      await selectProject(page, remoteProjectName)
      await verifyApprovalsAndAskUser(page, ctx, format, 'rr')
      expect(d.pageErrors).toEqual([])
      expect(d.reactErrors).toEqual([])
      const nextAnomalies = summarizeLogAnomalies(
        `next-to-rust-${format}`,
        await readAllLogs(d.dataDir, d.consoleLogPath)
      )
      expect(nextAnomalies).toEqual([])
    } catch (error) {
      failed = true
      await d.saveFailureArtifacts(`failure-next-to-rust-${format}`)
      throw error
    } finally {
      await d.dispose(failed)
      await ctx.close()
    }
  })
}

// =========================================================================
// 5. Combined queue + stop-pause + send-after-stop + offline queue
//    across both formats (roost/loro) and both executors (rust/node)
// =========================================================================
for (const daemonTarget of ['rust', 'node'] as const) {
  for (const format of ['roost', 'loro'] as const) {
    test(`Queue + Stop pause + send-after-stop + offline queue (${daemonTarget}, ${format})`, async () => {
      test.skip(
        daemonTarget === 'node' && !existsSync(stableCliEntry),
        `Stable Node CLI missing at ${stableCliEntry}`
      )
      const ctx = await startSharedSelfhost({ startDaemon: true, daemonTarget })
      const d = await createDesktopClient(ctx, 'next', `qstop-${daemonTarget}-${format}`)
      let failed = false
      let page: Page | undefined
      let sessionId = ''
      const tag = `[qstop:${daemonTarget}:${format}]`
      try {
        page = await d.signInAndOpenWorkspace({ roost: format === 'roost' })
        await expect.poll(() => d.bridge('isAgentStoreReady'), { timeout: 30000 }).toBe(true)
        const remoteProjectName = ctx.projectDir.split('/').at(-1)!
        await selectProject(page, remoteProjectName)

        const composer = () => page!.locator(COMPOSER_SELECTOR).first()
        const sendButton = () => page!.getByTestId('composer-send')
        const stopButton = () => page!.getByTestId('composer-stop')
        const viewport = () => page!.locator('[data-conversation-scroll-engine]')
        const queueRows = () => page!.locator('[data-message-queue-row]')

        const countAcpStarts = async (marker: string) =>
          (await readAcpEvents(ctx.acpEventLogPath)).filter(
            (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === marker
          ).length

        // Create session with an initial completed turn so the format is established.
        const initTok = `qs-init-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        await composer().fill(`[MARK:${initTok}]`)
        await expect(sendButton()).toBeEnabled({ timeout: 15000 })
        await sendButton().click()
        await expect
          .poll(() => routePath(page!), { timeout: 35000 })
          .toMatch(new RegExp(`^/${ctx.workspaceSlug}/sessions/[^/]+$`, 'u'))
        sessionId = routePath(page).split('/').at(-1)!
        await expect.poll(() => countAcpStarts(initTok), { timeout: 40000 }).toBe(1)
        await expect(stopButton()).toBeHidden({ timeout: 25000 })

        // (A) Queue 2 messages while running -> Stop -> switch session -> cold restart desktop -> restart executor.
        const hold1Barrier = join(d.tmpRoot, `qs-h1-${getCaseRng(test.info()).uuid()}`)
        const hold1Tok = `qs-h1-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        const q1Tok = `qs-q1-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        const q2Tok = `qs-q2-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        await composer().fill(`[MARK:${hold1Tok}] [SCRIPTED:HOLD:${hold1Barrier}]`)
        await sendButton().click()
        await expect
          .poll(() => existsSync(join(hold1Barrier, 'entered')), { timeout: 35000 })
          .toBe(true)

        await composer().fill(`[MARK:${q1Tok}]`)
        await sendButton().click()
        await expect(queueRows().filter({ hasText: q1Tok })).toBeVisible({ timeout: 25000 })
        await composer().fill(`[MARK:${q2Tok}]`)
        await sendButton().click()
        await expect(queueRows().filter({ hasText: q2Tok })).toBeVisible({ timeout: 25000 })

        await expect(stopButton()).toBeVisible({ timeout: 15000 })
        await stopButton().click()
        await expect
          .poll(
            async () =>
              (await readAcpEvents(ctx.acpEventLogPath)).some(
                (e) =>
                  e.event === 'prompt-end' && e.marker === hold1Tok && e.stop_reason === 'cancelled'
              ),
            { timeout: 30000 }
          )
          .toBe(true)
        await expect(stopButton()).toBeHidden({ timeout: 25000 })

        // Switch away, cold restart desktop, restart executor, then return.
        await d.bridgeOn(page, 'navigate', `/${ctx.workspaceSlug}/chat`)
        await expect(composer()).toBeEditable({ timeout: 20000 })
        page = await d.restartIntoWorkspace({ roost: format === 'roost' })
        await ctx.server.restartDaemon!()
        await navigateToSession(page, d, ctx.workspaceSlug, sessionId)

        // Confirm neither queued draft auto-executed and both display Paused.
        const q1Row = () => queueRows().filter({ hasText: q1Tok })
        const q2Row = () => queueRows().filter({ hasText: q2Tok })
        await expect(q1Row()).toBeVisible({ timeout: 30000 })
        await expect(q2Row()).toBeVisible({ timeout: 30000 })
        await expect(q1Row().locator('[data-queue-paused-tag]')).toBeVisible({ timeout: 15000 })
        await expect(q2Row().locator('[data-queue-paused-tag]')).toBeVisible({ timeout: 15000 })
        await page.waitForTimeout(2500)
        expect(await countAcpStarts(q1Tok)).toBe(0)
        expect(await countAcpStarts(q2Tok)).toBe(0)
        console.log(tag, 'A: paused across switch + cold restart + executor restart OK')

        // Manual Send on q1 executes q1 once and leaves q2 paused.
        const clickRowSend = async (row: ReturnType<Page['locator']>) => {
          const direct = row
            .getByRole('button', { name: /^(Send|Send now|发送|立即发送)$/u })
            .first()
          if (await direct.isVisible({ timeout: 2000 }).catch(() => false)) {
            await direct.click()
            return
          }
          await row.getByRole('button', { name: /^(More|更多)$/u }).click()
          await page
            .getByRole('menuitem', { name: /^(Send|Send now|发送|立即发送)$/u })
            .first()
            .click()
        }
        await clickRowSend(q1Row())
        await expect.poll(() => countAcpStarts(q1Tok), { timeout: 35000 }).toBe(1)
        await expect(
          viewport().getByText(`Echo: [MARK:${q1Tok}]`, { exact: false }).first()
        ).toBeVisible({ timeout: 35000 })
        await expect(stopButton()).toBeHidden({ timeout: 20000 })
        await expect(q2Row()).toBeVisible({ timeout: 10000 })
        await expect(q2Row().locator('[data-queue-paused-tag]')).toBeVisible({ timeout: 10000 })
        expect(await countAcpStarts(q2Tok)).toBe(0)

        // Manual Send on q2 executes q2 exactly once.
        await clickRowSend(q2Row())
        await expect.poll(() => countAcpStarts(q2Tok), { timeout: 35000 }).toBe(1)
        await expect(
          viewport().getByText(`Echo: [MARK:${q2Tok}]`, { exact: false }).first()
        ).toBeVisible({ timeout: 35000 })
        await expect(stopButton()).toBeHidden({ timeout: 20000 })
        expect(await countAcpStarts(q1Tok)).toBe(1)
        expect(await countAcpStarts(q2Tok)).toBe(1)
        console.log(tag, 'A: manual send executed q1 then q2 exactly once')

        // (B) Stop -> send a new holding message -> queue while running -> release -> queued auto-executes!
        const hold2Barrier = join(d.tmpRoot, `qs-h2-${getCaseRng(test.info()).uuid()}`)
        const hold2Tok = `qs-h2-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        await composer().fill(`[MARK:${hold2Tok}] [SCRIPTED:HOLD:${hold2Barrier}]`)
        await sendButton().click()
        await expect
          .poll(() => existsSync(join(hold2Barrier, 'entered')), { timeout: 35000 })
          .toBe(true)
        await expect(stopButton()).toBeVisible({ timeout: 15000 })
        await stopButton().click()
        await expect
          .poll(
            async () =>
              (await readAcpEvents(ctx.acpEventLogPath)).some(
                (e) =>
                  e.event === 'prompt-end' && e.marker === hold2Tok && e.stop_reason === 'cancelled'
              ),
            { timeout: 30000 }
          )
          .toBe(true)
        await expect(stopButton()).toBeHidden({ timeout: 25000 })

        const hold3Barrier = join(d.tmpRoot, `qs-h3-${getCaseRng(test.info()).uuid()}`)
        const hold3Tok = `qs-h3-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        const afterStopTok = `qs-after-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        await composer().fill(`[MARK:${hold3Tok}] [SCRIPTED:HOLD:${hold3Barrier}]`)
        await sendButton().click()
        await expect
          .poll(() => existsSync(join(hold3Barrier, 'entered')), { timeout: 35000 })
          .toBe(true)
        await composer().fill(`[MARK:${afterStopTok}]`)
        await sendButton().click()
        await expect(queueRows().filter({ hasText: afterStopTok })).toBeVisible({ timeout: 25000 })
        await writeAtomic(join(hold3Barrier, 'release'), 'go\n')
        await expect.poll(() => countAcpStarts(afterStopTok), { timeout: 40000 }).toBe(1)
        await expect(
          viewport().getByText(`Echo: [MARK:${afterStopTok}]`, { exact: false }).first()
        ).toBeVisible({ timeout: 40000 })
        await expect(stopButton()).toBeHidden({ timeout: 25000 })
        console.log(tag, 'B: send after Stop unpaused queue and auto-executed follow-up OK')

        // (C) Queue while machine is offline on a running session -> quit+restart desktop -> restart daemon -> executes once!
        const hold4Barrier = join(d.tmpRoot, `qs-h4-${getCaseRng(test.info()).uuid()}`)
        const hold4Tok = `qs-h4-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        const offQTok = `qs-offq-${daemonTarget}-${format}-${getCaseRng(test.info()).uuid().slice(0, 8)}`
        await composer().fill(`[MARK:${hold4Tok}] [SCRIPTED:HOLD:${hold4Barrier}]`)
        await sendButton().click()
        await expect
          .poll(() => existsSync(join(hold4Barrier, 'entered')), { timeout: 35000 })
          .toBe(true)
        await ctx.server.stopDaemon!()
        await page.waitForTimeout(1000)

        await composer().fill(`[MARK:${offQTok}]`)
        await expect(sendButton()).toBeEnabled({ timeout: 15000 })
        await sendButton().click()
        // Wait until accepted either in queue row, viewport, or local pending-queue row.
        const describeOffQ = async () => ({
          queueRow: await queueRows().filter({ hasText: offQTok }).count(),
          viewport: await viewport().getByText(offQTok, { exact: false }).count(),
          pageText: await page!.getByText(offQTok, { exact: false }).count(),
          composerHas: (
            (await composer()
              .inputValue()
              .catch(() => '')) || ''
          ).includes(offQTok)
        })
        await expect
          .poll(
            async () => {
              const s = await describeOffQ()
              return s.queueRow + s.viewport + s.pageText
            },
            { timeout: 25000 }
          )
          .toBeGreaterThan(0)
        // Wait for the offline RPC attempt to settle before restarting desktop.
        if (daemonTarget === 'rust') {
          await expect
            .poll(
              async () =>
                page!
                  .getByRole('button', { name: /^(Continue sending|继续发送)$/u })
                  .isVisible()
                  .catch(() => false),
              { timeout: 25000 }
            )
            .toBe(true)
            .catch(() => {})
        }
        const beforeRestart = await describeOffQ()
        expect(
          beforeRestart.queueRow + beforeRestart.viewport + beforeRestart.pageText
        ).toBeGreaterThan(0)
        expect(await countAcpStarts(offQTok)).toBe(0)

        // Quit & cold restart desktop while daemon is still offline.
        page = await d.restartIntoWorkspace({ roost: format === 'roost' })
        await navigateToSession(page, d, ctx.workspaceSlug, sessionId)
        await expect
          .poll(
            async () => {
              const s = await describeOffQ()
              return s.queueRow + s.viewport + s.pageText
            },
            { timeout: 30000 }
          )
          .toBeGreaterThan(0)
        expect(await countAcpStarts(offQTok)).toBe(0)

        // Bring daemon back online -> must auto-deliver exactly once without manual retry.
        const restartAt = Date.now()
        await ctx.server.restartDaemon!()
        let deliveredAfterMs: number | null = null
        await expect
          .poll(
            async () => {
              const count = await countAcpStarts(offQTok)
              if (count > 0 && deliveredAfterMs === null) {
                deliveredAfterMs = Date.now() - restartAt
              }
              return count
            },
            { timeout: 120000, intervals: [500, 1000, 2000] }
          )
          .toBe(1)
        await expect(
          viewport().getByText(`Echo: [MARK:${offQTok}]`, { exact: false }).first()
        ).toBeVisible({ timeout: 45000 })
        expect(await countAcpStarts(offQTok)).toBe(1)
        console.log(
          tag,
          `C: offline queue survived cold restart and auto-delivered deliveredAfterMs=${deliveredAfterMs}`
        )

        expect(d.pageErrors).toEqual([])
        expect(d.reactErrors).toEqual([])
      } catch (error) {
        failed = true
        await d.saveFailureArtifacts(`failure-qstop-${daemonTarget}-${format}`)
        throw error
      } finally {
        await d.dispose(failed)
        await ctx.close()
      }
    })
  }
}
