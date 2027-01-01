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

const COMPOSER_SELECTOR = '[data-keyboard-nav="composer"]'
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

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
  fields?: Record<string, unknown>
}

interface RpcCompletedEvent {
  target: string
  method: string
  op: string
  workspaceId: string
  sessionId: string
}

interface AcpEvent {
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
}

interface SeedBotResult {
  id: string
  name: string
  ownerUserId: string
  activeSessionId?: string
}

interface CollabRequestRow {
  toBotId: string
  requestId: string
  doc: Record<string, unknown>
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
    out.push({
      target: String(record.target),
      method,
      op: typeof fields.op === 'string' ? fields.op : '',
      workspaceId,
      sessionId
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

function findForbiddenRoostFallbackRpcs(lines: string[], sessionId?: string): RpcCompletedEvent[] {
  return parseRpcCompleted(lines).filter((ev) => {
    if (sessionId && ev.sessionId && ev.sessionId !== sessionId) return false
    return isForbiddenRoostFallbackOp(ev.op) || isForbiddenRoostFallbackOp(ev.method)
  })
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
  const timer = setTimeout(() => {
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
}

async function postJsonWithCookie(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  cookie?: string
): Promise<{ status: number; json: Record<string, unknown>; setCookie: string }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      ...(cookie ? { Cookie: cookie } : {})
    },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  const setCookie = res.headers.get('set-cookie') ?? ''
  return { status: res.status, json, setCookie }
}

async function seedColleagueWorkspaceMember(
  baseUrl: string,
  workspaceId: string,
  ownerCreds: { email: string; password: string },
  colleague: { email: string; password: string; name: string }
): Promise<{ userId: string }> {
  const ownerSignIn = await postJsonWithCookie(baseUrl, '/api/auth/sign-in/email', {
    email: ownerCreds.email,
    password: ownerCreds.password
  })
  expect(ownerSignIn.status).toBe(200)
  const ownerToken = String(ownerSignIn.json.token ?? '')
  expect(ownerToken).not.toBe('')
  const ownerCookie = `better-auth.session_token=${ownerToken}`

  const signUp = await postJsonWithCookie(baseUrl, '/api/auth/sign-up/email', {
    email: colleague.email,
    password: colleague.password,
    name: colleague.name
  })
  expect(signUp.status).toBe(200)
  const colleagueUserId = String((signUp.json.user as { id?: unknown } | undefined)?.id ?? '')
  const colleagueToken = String(signUp.json.token ?? '')
  expect(colleagueUserId).not.toBe('')
  expect(colleagueToken).not.toBe('')

  const invite = await postJsonWithCookie(
    baseUrl,
    '/api/auth/organization/invite-member',
    {
      email: colleague.email,
      role: 'member',
      organizationId: workspaceId
    },
    ownerCookie
  )
  expect(invite.status).toBe(200)
  const invitationId = String(invite.json.id ?? '')
  expect(invitationId).not.toBe('')

  const accept = await postJsonWithCookie(
    baseUrl,
    '/api/auth/organization/accept-invitation',
    { invitationId },
    `better-auth.session_token=${colleagueToken}`
  )
  expect(accept.status).toBe(200)

  return { userId: colleagueUserId }
}

async function readSessionHistoryBackendFromRiverrun(
  riverrunOrigin: string,
  workspaceId: string,
  sessionId: string
): Promise<string | null> {
  const { Flock } = await import('../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock = await import(
    join(repoRoot, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
  )
  const flock = new Flock(`meta-check-${randomUUID().slice(0, 8)}`)
  const streamId = `${workspaceId}:meta`
  const crdt = new streamsFlock.StreamsCrdt({
    streamUrl: `${riverrunOrigin}/ds/lody/${encodeURIComponent(streamId)}`,
    adapter: streamsFlock.createFlockAdapter(flock),
    snapshotCodec: streamsSnapshotCodec,
    auth: async () => 'parity-cloud-streams-token'
  })
  try {
    const res = await crdt.sync()
    if (!res.ok) return null
    const exported = flock.exportJson() as {
      entries?: Record<string, { d?: unknown; deleted?: boolean }>
    }
    const targetKey = JSON.stringify(['m', `session-${sessionId}`, 'historyBackend'])
    const entry = exported.entries?.[targetKey]
    return entry && !entry.deleted && typeof entry.d === 'string' ? entry.d : null
  } finally {
    await crdt.close().catch(() => undefined)
    flock.free?.()
  }
}

async function readCollabRequestRowsFromRiverrun(
  riverrunOrigin: string,
  workspaceId: string
): Promise<CollabRequestRow[]> {
  const { Flock } = await import('../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock = await import(
    join(repoRoot, 'apps/cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
  )
  const flock = new Flock(`br-reader-${randomUUID().slice(0, 8)}`)
  const streamId = `${workspaceId}:br`
  const crdt = new streamsFlock.StreamsCrdt({
    streamUrl: `${riverrunOrigin}/ds/lody/${encodeURIComponent(streamId)}`,
    adapter: streamsFlock.createFlockAdapter(flock),
    snapshotCodec: streamsSnapshotCodec,
    auth: async () => 'parity-cloud-streams-token'
  })
  try {
    const res = await crdt.sync()
    if (!res.ok) return []
    const exported = flock.exportJson() as {
      entries?: Record<string, { d?: unknown; deleted?: boolean }>
    }
    const rows: CollabRequestRow[] = []
    for (const [rawKey, entry] of Object.entries(exported.entries ?? {})) {
      if (!entry || entry.deleted || !entry.d || typeof entry.d !== 'object') continue
      let parsedKey: unknown
      try {
        parsedKey = JSON.parse(rawKey)
      } catch {
        continue
      }
      if (
        Array.isArray(parsedKey) &&
        parsedKey.length === 3 &&
        parsedKey[0] === 'request' &&
        typeof parsedKey[1] === 'string' &&
        typeof parsedKey[2] === 'string'
      ) {
        rows.push({
          toBotId: parsedKey[1],
          requestId: parsedKey[2],
          doc: entry.d as Record<string, unknown>
        })
      }
    }
    return rows
  } finally {
    await crdt.close().catch(() => undefined)
    flock.free?.()
  }
}

interface BotCloudDesktopFixture {
  readonly dataDir: string
  readonly acpEventLogPath: string
  readonly convexUrl: string
  readonly riverrunOrigin: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly userId: string
  readonly ownerEmail: string
  readonly ownerPassword: string
  readonly pageErrors: string[]
  readonly reactErrors: string[]
  app?: ElectronApplication
  page?: Page
  launch(): Promise<Page>
  invoke<T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(): Promise<void>
  signInAndOpenWorkspace(): Promise<Page>
  saveFailureArtifacts(prefix: string): Promise<void>
  dispose(failed: boolean): Promise<void>
}

async function createBotCloudDesktop(): Promise<BotCloudDesktopFixture> {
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

  const fixture: BotCloudDesktopFixture = {
    dataDir,
    acpEventLogPath: server.acpEventLogPath,
    convexUrl: url,
    riverrunOrigin: server.riverrunOrigin,
    workspaceId,
    workspaceSlug,
    userId,
    ownerEmail: email,
    ownerPassword: password,
    pageErrors: [],
    reactErrors: [],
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
        LODY_DEMO_ENABLE_BOT_MODE: '1',
        LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
        LODY_E2E_SELFHOST_URL: url,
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
        void appendFile(consoleLogPath, `[${msg.type()}] ${text}\n`)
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
    async presetPage() {
      const page = fixture.page!
      await page.evaluate(() => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', 'true')
        localStorage.setItem('lody-bot-mode-beta-enabled', 'true')
      })
      await page.reload()
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    },
    async signInAndOpenWorkspace() {
      const page = await fixture.launch()
      await fixture.invoke('auth.signInWithDevEmailPassword', {
        email,
        password,
        rememberMe: true
      })
      await fixture.invoke('auth.setActive', { organizationId: workspaceId })
      await fixture.presetPage()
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
      if (failed) {
        await fixture.saveFailureArtifacts('failure')
      }
      if (fixture.app) {
        await closeDesktopApp(fixture.app).catch(() => undefined)
        fixture.app = undefined
      }
      await box.close().catch(() => undefined)
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  return fixture
}

test('main desktop cloud: @colleague mention in own Roost Primary Bot renders one user bubble + one request card without triggering own Bot ACP and survives cold restart', async ({}, testInfo) => {
  expect(existsSync(mainEntry), `Missing Electron main bundle at ${mainEntry}`).toBe(true)
  expect(existsSync(appServerBin), `Missing lody-app-server at ${appServerBin}`).toBe(true)
  expect(existsSync(rustCliBin), `Missing rust lody CLI at ${rustCliBin}`).toBe(true)
  expect(existsSync(scriptedAcpBin), `Missing lody-scripted-acp at ${scriptedAcpBin}`).toBe(true)

  const d = await createBotCloudDesktop()
  let failed = false
  try {
    // 1. Add colleague member "Alice" to the mock cloud organization before launching Bot chat.
    const colleague = await seedColleagueWorkspaceMember(
      d.convexUrl,
      d.workspaceId,
      { email: d.ownerEmail, password: d.ownerPassword },
      {
        email: `alice-${randomUUID().slice(0, 8)}@lody.local`,
        password: `alice-pass-${randomUUID().slice(0, 8)}`,
        name: 'Alice'
      }
    )

    const page = await d.signInAndOpenWorkspace()
    await expect.poll(() => d.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)

    const agent = await d.bridge<{ id: string; machineId: string; name: string }>(
      'seedCustomAgent',
      {
        name: 'Bot Scripted ACP',
        command: scriptedAcpBin,
        args: ['--event-log', d.acpEventLogPath]
      }
    )
    expect(agent.id).toBeTruthy()

    // 2. Seed own Primary Bot (Roost session) and colleague Primary Bot.
    const ownPrimary = await d.bridge<SeedBotResult>('seedBot', {
      kind: 'primary',
      name: 'My Assistant',
      agentConfigId: agent.id,
      skipMemory: true
    })
    expect(ownPrimary.id).toBe(`bot:primary:${d.workspaceId}:${d.userId}`)
    expect(ownPrimary.activeSessionId).toBeTruthy()
    const ownSessionId = ownPrimary.activeSessionId!
    await expect
      .poll(
        () => readSessionHistoryBackendFromRiverrun(d.riverrunOrigin, d.workspaceId, ownSessionId),
        { timeout: 20000 }
      )
      .toBe('roost')

    const colleaguePrimary = await d.bridge<SeedBotResult>('seedBot', {
      kind: 'primary',
      name: 'Alice Bot',
      ownerUserId: colleague.userId,
      visibility: 'workspace',
      createSession: false,
      skipMemory: true
    })
    expect(colleaguePrimary.id).toBe(`bot:primary:${d.workspaceId}:${colleague.userId}`)

    // 3. Navigate into own Primary Bot conversation and wait for Bot catalog + composer readiness.
    await d.bridge('navigate', '/$workspaceName/bots/$botId', {
      workspaceName: d.workspaceSlug,
      botId: ownPrimary.id
    })
    await expect(page.getByTestId('bot-session-top-bar')).toContainText('My Assistant', {
      timeout: 30000
    })
    await expect(page.locator(`[data-bot-navigation-open="${colleaguePrimary.id}"]`)).toBeVisible({
      timeout: 30000
    })

    const composer = page.locator(COMPOSER_SELECTOR).first()
    await expect(composer).toBeEditable({ timeout: 20000 })

    // 4. Genuinely type "@Alice", select the colleague mention from the popup, type message, and send.
    const markerText = `Please check release blocker ${randomUUID().slice(0, 8)}`
    const traceBeforeSend = (await readDaemonTrace(d.dataDir)).length

    await composer.click()
    await page.keyboard.type('@Alice')

    const mentionOption = page
      .locator('[role="listbox"] [role="option"]')
      .filter({ hasText: 'Alice' })
      .first()
    await expect(mentionOption).toBeVisible({ timeout: 15000 })
    await mentionOption.click()

    await expect(
      composer.locator(`[data-mention-kind="bot"][data-mention-value="${colleaguePrimary.id}"]`)
    ).toBeVisible({ timeout: 10000 })
    await expect(page.locator('[data-bot-collab-send-mode]')).toBeVisible({ timeout: 10000 })

    await composer.click()
    await page.keyboard.type(` ${markerText}`)
    const sendButton = page.getByTestId('composer-send')
    await expect(sendButton).toBeEnabled({ timeout: 10000 })
    await sendButton.click()

    // 5. Verify live UI renders exactly 1 user bubble and 1 colleague request card.
    const userBubbles = page.locator('[data-bot-user-message]')
    const requestCards = page.locator('[data-testid="bot-collab-request-card"]')

    await expect(requestCards).toHaveCount(1, { timeout: 25000 })
    await expect(userBubbles).toHaveCount(1, { timeout: 25000 })
    await expect(page.locator('[data-bot-user-message] [data-user-message-bubble]')).toHaveCount(1)

    const requestId = await requestCards.first().getAttribute('data-request-id')
    expect(requestId).toMatch(/^req_/)
    await expect(requestCards.first()).toHaveAttribute('data-request-direction', 'outgoing')
    await expect(requestCards.first()).toHaveAttribute('data-request-status', 'pending')
    await expect(requestCards.first()).toContainText(markerText)

    const userAnchor = page.locator(
      `[data-coordinator-anchor-id="turn:bot_collab_request_user:${requestId}"]`
    )
    await expect(userAnchor).toBeVisible({ timeout: 15000 })
    await expect(userBubbles.first()).toContainText('Alice')
    await expect(userBubbles.first()).toContainText(markerText)

    // 6. Verify exactly 1 colleague request reached mock cloud ({workspaceId}:br) on Riverrun.
    let syncedRows: CollabRequestRow[] = []
    await expect
      .poll(
        async () => {
          syncedRows = await readCollabRequestRowsFromRiverrun(d.riverrunOrigin, d.workspaceId)
          return syncedRows.length
        },
        { timeout: 20000 }
      )
      .toBe(1)

    expect(syncedRows[0]).toMatchObject({
      toBotId: colleaguePrimary.id,
      requestId,
      doc: {
        id: requestId,
        toBotId: colleaguePrimary.id,
        toOwnerUserId: colleague.userId,
        fromUserId: d.userId,
        fromSessionId: ownSessionId,
        status: 'pending'
      }
    })
    expect(String(syncedRows[0]!.doc.prompt ?? '')).toContain(markerText)

    // 7. Verify own Bot was NOT triggered (ACP prompt-start === 0 and no input/submit),
    //    and canonical session/upsertTurn handled persistence with 0 forbidden Roost fallbacks.
    const postSendTrace = (await readDaemonTrace(d.dataDir)).slice(traceBeforeSend)
    const rpcEvents = parseRpcCompleted(postSendTrace)
    const upsertCalls = rpcEvents.filter((ev) => ev.method === 'session/upsertTurn')
    expect(upsertCalls.length).toBeGreaterThanOrEqual(2)
    const submitCallsForOwnSession = rpcEvents.filter(
      (ev) => ev.method === 'input/submit' && ev.sessionId === ownSessionId
    )
    expect(submitCallsForOwnSession).toEqual([])
    expect(findForbiddenRoostFallbackRpcs(postSendTrace, ownSessionId)).toEqual([])

    const acpBeforeRestart = await readAcpEvents(d.acpEventLogPath)
    expect(acpBeforeRestart.filter((ev) => ev.event === 'prompt-start')).toEqual([])

    await page
      .screenshot({ path: testInfo.outputPath('before-cold-restart.png') })
      .catch(() => undefined)

    // 8. Cold restart Desktop against the same dataDir/profileDir/mock cloud and verify persistence.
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
    await d.bridge('navigate', '/$workspaceName/bots/$botId', {
      workspaceName: d.workspaceSlug,
      botId: ownPrimary.id
    })
    await expect(restartedPage.getByTestId('bot-session-top-bar')).toContainText('My Assistant', {
      timeout: 30000
    })
    await expect(
      restartedPage.locator(`[data-window-session-stream-ready="${ownSessionId}"]`)
    ).toBeVisible({ timeout: 30000 })

    const restartedCards = restartedPage.locator('[data-testid="bot-collab-request-card"]')
    const restartedUserBubbles = restartedPage.locator('[data-bot-user-message]')
    await expect(restartedCards).toHaveCount(1, { timeout: 25000 })
    await expect(restartedUserBubbles).toHaveCount(1, { timeout: 25000 })
    await expect(
      restartedPage.locator('[data-bot-user-message] [data-user-message-bubble]')
    ).toHaveCount(1)
    await expect(restartedCards.first()).toHaveAttribute('data-request-id', requestId!)
    await expect(restartedCards.first()).toHaveAttribute('data-request-direction', 'outgoing')
    await expect(restartedCards.first()).toHaveAttribute('data-request-status', 'pending')
    await expect(restartedCards.first()).toContainText(markerText)
    await expect(
      restartedPage.locator(
        `[data-coordinator-anchor-id="turn:bot_collab_request_user:${requestId}"]`
      )
    ).toBeVisible({ timeout: 15000 })
    await expect(restartedUserBubbles.first()).toContainText('Alice')
    await expect(restartedUserBubbles.first()).toContainText(markerText)

    // Still 0 ACP prompt-starts and still exactly 1 colleague request on Riverrun.
    const acpAfterRestart = await readAcpEvents(d.acpEventLogPath)
    expect(acpAfterRestart.filter((ev) => ev.event === 'prompt-start')).toEqual([])
    const rowsAfterRestart = await readCollabRequestRowsFromRiverrun(
      d.riverrunOrigin,
      d.workspaceId
    )
    expect(rowsAfterRestart).toHaveLength(1)
    expect(rowsAfterRestart[0]!.requestId).toBe(requestId)

    const fullTrace = await readDaemonTrace(d.dataDir)
    expect(findForbiddenRoostFallbackRpcs(fullTrace, ownSessionId)).toEqual([])
    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])

    await restartedPage
      .screenshot({ path: testInfo.outputPath('after-cold-restart.png') })
      .catch(() => undefined)
  } catch (err) {
    failed = true
    throw err
  } finally {
    await d.dispose(failed)
  }
})
