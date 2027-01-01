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
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug'

test.setTimeout(240000)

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
  readonly projectDir: string
  ensureStream(streamId: string): Promise<void>
  writeFlock(streamId: string, populate: (flock: FlockLike) => void): Promise<void>
  addMember(input: {
    email: string
    password: string
    name: string
  }): Promise<{ userId: string; email: string; password: string; name: string }>
  setSessionSharedWithTeam(machineId: string, sessionId: string, shared: boolean): Promise<void>
  close(): Promise<void>
}

interface FlockLike {
  set(key: unknown[], value: unknown): void
  delete?(key: unknown[]): void
  free?(): void
}

async function startSharedSelfhost(): Promise<SelfhostContext> {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { Flock } = await import('../../cli-rs/parity-e2e/harness.mts')
  const streamsFlock = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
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

  const streamAuth = async () => 'parity-cloud-streams-token'
  const ensureStream = async (streamId: string): Promise<void> => {
    const streamUrl = `${server.internalHttpOrigin}/ds/lody/${encodeURIComponent(streamId)}`
    const resp = await fetch(streamUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${await streamAuth()}`
      },
      signal: AbortSignal.timeout(5000)
    })
    expect([200, 201, 409], `PUT ${streamId} failed with ${resp.status}`).toContain(resp.status)
    await resp.arrayBuffer()
  }

  const writeFlock = async (
    streamId: string,
    populate: (flock: FlockLike) => void
  ): Promise<void> => {
    await ensureStream(streamId)
    const flock = new Flock(`parity-seed-${randomUUID().slice(0, 8)}`)
    const crdt = new streamsFlock.StreamsCrdt({
      streamUrl: `${server.internalHttpOrigin}/ds/lody/${encodeURIComponent(streamId)}`,
      adapter: streamsFlock.createFlockAdapter(flock),
      snapshotCodec: streamsSnapshotCodec,
      auth: streamAuth
    })
    await crdt.join()
    populate(flock as unknown as FlockLike)
    const res = await crdt.sync()
    expect(res.ok, `Flock sync failed for ${streamId}: ${JSON.stringify(res)}`).toBe(true)
    await crdt.close?.()
    flock.free?.()
  }

  const extractCookie = (resp: Response): string => {
    const raw = resp.headers.get('set-cookie') ?? resp.headers.get('set-better-auth-cookie') ?? ''
    const match = raw.match(/better-auth\.session_token=[^;]+/)
    expect(match, `Missing session cookie in auth response (${resp.status})`).toBeTruthy()
    return match![0]
  }

  const addMember = async (input: { email: string; password: string; name: string }) => {
    const ownerSignIn = await fetch(`${url}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({ email, password })
    })
    expect(ownerSignIn.status).toBe(200)
    const ownerCookie = extractCookie(ownerSignIn)

    const inviteResp = await fetch(`${url}/api/auth/organization/invite-member`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url, cookie: ownerCookie },
      body: JSON.stringify({ email: input.email, role: 'member', organizationId: workspaceId })
    })
    expect(inviteResp.status, `invite-member failed: ${inviteResp.status}`).toBe(200)
    const invitation = (await inviteResp.json()) as { id: string }
    expect(invitation.id).toBeTruthy()

    const signUpResp = await fetch(`${url}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url },
      body: JSON.stringify({
        email: input.email,
        password: input.password,
        name: input.name
      })
    })
    expect(signUpResp.status, `sign-up failed: ${signUpResp.status}`).toBe(200)
    const signUpBody = (await signUpResp.json()) as { user: { id: string } }
    const colleagueCookie = extractCookie(signUpResp)

    const acceptResp = await fetch(`${url}/api/auth/organization/accept-invitation`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: url, cookie: colleagueCookie },
      body: JSON.stringify({ invitationId: invitation.id })
    })
    expect(acceptResp.status, `accept-invitation failed: ${acceptResp.status}`).toBe(200)

    return {
      userId: signUpBody.user.id,
      email: input.email,
      password: input.password,
      name: input.name
    }
  }

  const setSessionSharedWithTeam = async (
    machineId: string,
    sessionId: string,
    shared: boolean
  ) => {
    const resp = await fetch(`${url}/api/mutation`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: 'machines:setSessionReadSharedWithTeam',
        args: { workspaceId, machineId, sessionId, sharedWithTeam: shared }
      })
    })
    expect(resp.status, `setSessionReadSharedWithTeam failed: ${resp.status}`).toBe(200)
  }

  return {
    server,
    url,
    workspaceId,
    workspaceSlug,
    email,
    password,
    userId,
    projectDir: server.projectDir,
    ensureStream,
    writeFlock,
    addMember,
    setSessionSharedWithTeam,
    async close() {
      requests.unsubscribe(observe)
      await server.close()
    }
  }
}

interface DesktopClient {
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
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(page: Page, options?: { roost?: boolean; botMode?: boolean }): Promise<void>
  signInAndOpenWorkspace(options?: {
    email?: string
    password?: string
    expectedUserId?: string
    roost?: boolean
    botMode?: boolean
  }): Promise<Page>
  reopenWorkspace(options?: { roost?: boolean; botMode?: boolean }): Promise<Page>
  saveFailureArtifacts(prefix: string): Promise<void>
  dispose(failed: boolean): Promise<void>
}

async function createDesktopClient(ctx: SelfhostContext, label: string): Promise<DesktopClient> {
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
    tmpRoot,
    dataDir,
    profileDir,
    consoleLogPath,
    pageErrors: [],
    reactErrors: [],
    label,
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
      const page = client.page!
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
    async presetPage(page: Page, options = {}) {
      await page.evaluate(
        ({ roost, botMode }) => {
          localStorage.setItem('lody-language', JSON.stringify('en'))
          localStorage.setItem('lody-developer-mode-enabled', 'true')
          localStorage.setItem('lody-roost-history-enabled', roost ? 'true' : 'false')
          localStorage.setItem('lody-bot-mode-beta-enabled', botMode ? 'true' : 'false')
        },
        { roost: options.roost ?? true, botMode: options.botMode ?? true }
      )
      await page.reload()
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    },
    async signInAndOpenWorkspace(options = {}) {
      const page = await client.launch()
      const login = await client.invoke<{ data?: { user?: { id?: string } } }>(
        'auth.signInWithDevEmailPassword',
        {
          email: options.email ?? ctx.email,
          password: options.password ?? ctx.password,
          rememberMe: true
        }
      )
      expect(login.data?.user?.id).toBe(options.expectedUserId ?? ctx.userId)
      await client.invoke('auth.setActive', { organizationId: ctx.workspaceId })
      await client.presetPage(page, {
        roost: options.roost ?? true,
        botMode: options.botMode ?? true
      })
      await waitForRuntimeReady(page)
      await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await expect
        .poll(() => client.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async reopenWorkspace(options = {}) {
      if (client.app) {
        await closeDesktopApp(client.app)
        client.app = undefined
      }
      const page = await client.launch()
      await client.presetPage(page, {
        roost: options.roost ?? true,
        botMode: options.botMode ?? true
      })
      await waitForRuntimeReady(page)
      await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
      await expect
        .poll(() => client.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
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
        console.log(`[main-desktop-cloud-parity-features:${label}] preserved temp root:`, tmpRoot)
      } else {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
  return client
}

test.describe('main desktop cloud parity features (#5628, sidebar, catalog)', () => {
  test('#5628 teammate Bot chat: two accounts send, receive, and persist across cold restart', async () => {
    const ctx = await startSharedSelfhost()
    const owner = await createDesktopClient(ctx, 'bot-owner')
    const colleague = await createDesktopClient(ctx, 'bot-colleague')
    let failed = false
    try {
      const colleagueAcct = await ctx.addMember({
        email: 'colleague@selfhost.test',
        password: 'ColleaguePassword123!',
        name: 'Alice Colleague'
      })

      const ownerPrimaryBotId = `bot:primary:${ctx.workspaceId}:${ctx.userId}`
      const colleaguePrimaryBotId = `bot:primary:${ctx.workspaceId}:${colleagueAcct.userId}`
      const ownerBotSessionId = `session-bot-owner-${randomUUID().slice(0, 8)}`
      const colleagueBotSessionId = `session-bot-colleague-${randomUUID().slice(0, 8)}`
      const now = Date.now()
      const nowIso = new Date(now).toISOString()
      const ownerMachineId = 'machine-bot-owner'
      const colleagueMachineId = 'machine-bot-colleague'

      await ctx.writeFlock(`${ctx.workspaceId}:meta`, (flock) => {
        for (const [mid, uid, name] of [
          [ownerMachineId, ctx.userId, 'Owner Machine'],
          [colleagueMachineId, colleagueAcct.userId, 'Colleague Machine']
        ] as const) {
          const room = `machine-${mid}`
          flock.set(['e', room], true)
          flock.set(['m', room, 'id'], mid)
          flock.set(['m', room, 'name'], name)
          flock.set(['m', room, 'userId'], uid)
        }
        for (const [sid, mid, uid, botId, title] of [
          [ownerBotSessionId, ownerMachineId, ctx.userId, ownerPrimaryBotId, 'Owner Primary Bot'],
          [
            colleagueBotSessionId,
            colleagueMachineId,
            colleagueAcct.userId,
            colleaguePrimaryBotId,
            'Alice Primary Bot'
          ]
        ] as const) {
          const room = `session-${sid}`
          flock.set(['e', room], true)
          flock.set(['m', room, 'id'], sid)
          flock.set(['m', room, 'machineId'], mid)
          flock.set(['m', room, 'userId'], uid)
          flock.set(['m', room, 'title'], title)
          flock.set(['m', room, 'titleSource'], 'user')
          flock.set(['m', room, 'cliType'], 'custom')
          flock.set(['m', room, 'agentType'], 'scripted-conformance')
          flock.set(['m', room, 'isArchived'], false)
          flock.set(['m', room, 'createdAt'], nowIso)
          flock.set(['m', room, 'updatedAt'], nowIso)
          flock.set(['m', room, 'lastMessageAt'], now)
          flock.set(['m', room, 'lastActivityAt'], now)
          flock.set(['m', room, 'status'], { type: 'idle' })
          flock.set(['m', room, 'historyBackend'], 'roost')
          flock.set(['m', room, 'bot'], { botId, kind: 'primary' })
        }
      })

      await ctx.ensureStream(`${ctx.workspaceId}:br`)
      await ctx.writeFlock(`${ctx.workspaceId}:wf:workspace`, (flock) => {
        flock.set(['bot', ownerPrimaryBotId], {
          v: 1,
          id: ownerPrimaryBotId,
          kind: 'primary',
          ownerUserId: ctx.userId,
          visibility: 'workspace',
          name: 'Owner Bot',
          activeSessionId: ownerBotSessionId,
          machineId: ownerMachineId,
          createdAt: now,
          updatedAt: now,
          revision: 1
        })
        flock.set(['bot', colleaguePrimaryBotId], {
          v: 1,
          id: colleaguePrimaryBotId,
          kind: 'primary',
          ownerUserId: colleagueAcct.userId,
          visibility: 'workspace',
          name: 'Alice Bot',
          activeSessionId: colleagueBotSessionId,
          machineId: colleagueMachineId,
          createdAt: now,
          updatedAt: now,
          revision: 1
        })
      })

      const ownerPage = await owner.signInAndOpenWorkspace({ roost: true, botMode: true })
      const colleaguePage = await colleague.signInAndOpenWorkspace({
        email: colleagueAcct.email,
        password: colleagueAcct.password,
        expectedUserId: colleagueAcct.userId,
        roost: true,
        botMode: true
      })

      await owner.bridge('navigate', `/${ctx.workspaceSlug}/bots/${ownerPrimaryBotId}`)
      await expect(ownerPage.getByTestId('bot-session-top-bar')).toContainText('Owner Bot', {
        timeout: 25000
      })

      await colleague.bridge('navigate', `/${ctx.workspaceSlug}/bots/${ownerPrimaryBotId}`)
      const colleagueChat = colleaguePage.getByTestId('colleague-bot-chat')
      await expect(colleagueChat).toBeVisible({ timeout: 25000 })
      const colleagueComposer = colleagueChat.locator('[data-keyboard-nav="composer"]')
      await expect(colleagueComposer).toBeEditable({ timeout: 20000 })

      const msgText = `Release check ${randomUUID().slice(0, 8)}?`
      await colleagueComposer.fill(msgText)
      await colleagueChat.getByRole('button', { name: 'Send', exact: true }).click()

      const sentBubble = colleagueChat
        .locator('[data-colleague-entry="message"][data-request-status="pending"]')
        .filter({ hasText: msgText })
      await expect(sentBubble).toBeVisible({ timeout: 20000 })
      await expect(colleagueComposer).toHaveText('')

      // Owner desktop receives the incoming request live.
      const approvalCard = ownerPage
        .locator('[data-testid="bot-collab-approval-card"][data-request-status="pending"]')
        .filter({ hasText: msgText })
      const taskBoardCard = ownerPage
        .locator('[data-bot-task-board-collab] [data-bot-task-board-collab-id]')
        .filter({ hasText: msgText })
      await expect(approvalCard.or(taskBoardCard).first()).toBeVisible({ timeout: 30000 })

      // Cold restart both desktops and confirm the message persists for both accounts.
      const ownerPageAfter = await owner.reopenWorkspace({ roost: true, botMode: true })
      const colleaguePageAfter = await colleague.reopenWorkspace({ roost: true, botMode: true })

      await colleague.bridge('navigate', `/${ctx.workspaceSlug}/bots/${ownerPrimaryBotId}`)
      const colleagueChatAfter = colleaguePageAfter.getByTestId('colleague-bot-chat')
      await expect(
        colleagueChatAfter
          .locator('[data-colleague-entry="message"][data-request-status="pending"]')
          .filter({ hasText: msgText })
      ).toBeVisible({ timeout: 30000 })

      await owner.bridge('navigate', `/${ctx.workspaceSlug}/bots/${ownerPrimaryBotId}`)
      const approvalCardAfter = ownerPageAfter
        .locator('[data-testid="bot-collab-approval-card"][data-request-status="pending"]')
        .filter({ hasText: msgText })
      const taskBoardCardAfter = ownerPageAfter
        .locator('[data-bot-task-board-collab] [data-bot-task-board-collab-id]')
        .filter({ hasText: msgText })
      await expect(approvalCardAfter.or(taskBoardCardAfter).first()).toBeVisible({
        timeout: 30000
      })

      expect([...owner.pageErrors, ...colleague.pageErrors]).toEqual([])
      expect([...owner.reactErrors, ...colleague.reactErrors]).toEqual([])
    } catch (error) {
      failed = true
      await owner.saveFailureArtifacts('failure-bot-collab')
      await colleague.saveFailureArtifacts('failure-bot-collab')
      throw error
    } finally {
      await owner.dispose(failed)
      await colleague.dispose(failed)
      await ctx.close()
    }
  })

  test('sidebar offline machine filter, shared badge, project default MCP, and Bot memory persist across cold restart', async () => {
    const ctx = await startSharedSelfhost()
    const d = await createDesktopClient(ctx, 'parity-ui')
    let failed = false
    try {
      const page = await d.signInAndOpenWorkspace({ roost: true, botMode: true })
      await expect.poll(() => d.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
      const project = await d.bridge<{
        localProjectId: string
        name: string
        rootPath: string
        machineId: string
      }>('addLocalProject', ctx.projectDir)

      const offlineMachineId = 'machine-offline-parity'
      const offlineMachineName = 'Offline Studio'
      const offlineSessionId = `session-offline-${randomUUID().slice(0, 8)}`
      const sharedSessionId = `session-shared-${randomUUID().slice(0, 8)}`
      const mcpServerId = `mcp-parity-${randomUUID().slice(0, 8)}`
      const mcpServerName = 'E2E Default MCP'
      const memoryRepoId = 'mem-parity-bot'
      const memoryRepoName = 'E2E Bot Memory'
      const ownerPrimaryBotId = `bot:primary:${ctx.workspaceId}:${ctx.userId}`
      const ownerBotSessionId = `session-bot-parity-${randomUUID().slice(0, 8)}`
      const now = Date.now()
      const nowIso = new Date(now).toISOString()
      const projectMcpKey = JSON.stringify([
        'v1',
        'local',
        project.machineId,
        project.localProjectId
      ])

      await ctx.writeFlock(`${ctx.workspaceId}:meta`, (flock) => {
        const offlineRoom = `machine-${offlineMachineId}`
        flock.set(['e', offlineRoom], true)
        flock.set(['m', offlineRoom, 'id'], offlineMachineId)
        flock.set(['m', offlineRoom, 'name'], offlineMachineName)
        flock.set(['m', offlineRoom, 'userId'], ctx.userId)

        const writeSession = (
          sid: string,
          mid: string,
          title: string,
          extra: Record<string, unknown> = {}
        ) => {
          const room = `session-${sid}`
          flock.set(['e', room], true)
          flock.set(['m', room, 'id'], sid)
          flock.set(['m', room, 'machineId'], mid)
          flock.set(['m', room, 'userId'], ctx.userId)
          flock.set(['m', room, 'title'], title)
          flock.set(['m', room, 'titleSource'], 'user')
          flock.set(['m', room, 'cliType'], 'custom')
          flock.set(['m', room, 'agentType'], 'scripted-conformance')
          flock.set(['m', room, 'isArchived'], false)
          flock.set(['m', room, 'createdAt'], nowIso)
          flock.set(['m', room, 'updatedAt'], nowIso)
          flock.set(['m', room, 'lastMessageAt'], now)
          flock.set(['m', room, 'lastActivityAt'], now)
          flock.set(['m', room, 'status'], { type: 'idle' })
          flock.set(['m', room, 'historyBackend'], 'roost')
          for (const [k, v] of Object.entries(extra)) {
            flock.set(['m', room, k], v)
          }
        }

        writeSession(offlineSessionId, offlineMachineId, 'Offline Machine Task', {
          project: {
            kind: 'local',
            localProjectId: 'proj-offline-parity',
            name: 'offline-repo',
            rootPath: '/tmp/offline-repo'
          }
        })
        writeSession(sharedSessionId, project.machineId, 'Shared Parity Task', {
          project: {
            kind: 'local',
            localProjectId: project.localProjectId,
            name: project.name,
            rootPath: project.rootPath
          }
        })
        writeSession(ownerBotSessionId, project.machineId, 'Primary Bot Parity', {
          bot: { botId: ownerPrimaryBotId, kind: 'primary' }
        })
      })

      await ctx.setSessionSharedWithTeam(project.machineId, sharedSessionId, true)

      await ctx.writeFlock(`${ctx.workspaceId}:wf:workspace`, (flock) => {
        flock.set(['mcpServer', mcpServerId], {
          id: mcpServerId,
          name: mcpServerName,
          description: 'Seeded default MCP for desktop parity E2E',
          transport: 'stdio',
          createdAt: now,
          updatedAt: now
        })
        flock.set(['projectMcpDefault', projectMcpKey], {
          ids: [mcpServerId]
        })
        flock.set(['memoryRepo', memoryRepoId], {
          v: 1,
          id: memoryRepoId,
          name: memoryRepoName,
          description: 'Seeded memory repo for desktop parity E2E',
          ownerUserId: ctx.userId,
          visibility: 'workspace',
          storage: { kind: 'local', machineId: project.machineId },
          createdAt: now,
          updatedAt: now,
          revision: 1
        })
        flock.set(['bot', ownerPrimaryBotId], {
          v: 1,
          id: ownerPrimaryBotId,
          kind: 'primary',
          ownerUserId: ctx.userId,
          visibility: 'workspace',
          name: 'Parity Owner Bot',
          activeSessionId: ownerBotSessionId,
          machineId: project.machineId,
          memory: { providerId: 'lody', memoryId: memoryRepoId },
          createdAt: now,
          updatedAt: now,
          revision: 1
        })
      })

      const verifyAll = async (activePage: Page) => {
        // 1. Offline machine filter remains visible and selectable across filter toggles.
        await d.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
        const filterBtn = activePage.getByRole('button', { name: 'Filter sidebar' })
        await expect(filterBtn).toBeVisible({ timeout: 25000 })
        await filterBtn.click()
        const machineTrigger = activePage.getByRole('menuitem', { name: /Machine/i })
        await expect(machineTrigger).toBeVisible({ timeout: 10000 })
        await machineTrigger.hover()
        const offlineRow = activePage
          .locator('[data-sidebar-filter-machine-row]')
          .filter({ hasText: new RegExp(`${offlineMachineName}|${offlineMachineId}`) })
        await expect(offlineRow).toBeVisible({ timeout: 15000 })
        await expect(offlineRow).toContainText(/Offline/i)
        await offlineRow.click()
        // Filter chip appears and sidebar narrows to the offline machine's task.
        await expect(
          activePage.locator(`[data-id="session:${offlineSessionId}"]`).first()
        ).toBeVisible({ timeout: 15000 })
        await expect(activePage.locator(`[data-id="session:${sharedSessionId}"]`)).toHaveCount(0)
        // Re-hover Machine submenu to verify offline machine stays listed and checked.
        await machineTrigger.hover()
        await expect(offlineRow).toBeVisible({ timeout: 10000 })
        await expect(offlineRow).toHaveAttribute('aria-checked', 'true')
        // Uncheck to restore all machines.
        await offlineRow.click()
        await activePage.keyboard.press('Escape')

        // 2. Shared session shows team sharing visibility (and no "Share with team…" action).
        const sharedRow = activePage.locator(`[data-id="session:${sharedSessionId}"]`).first()
        await expect(sharedRow).toBeVisible({ timeout: 20000 })
        await sharedRow.click({ button: 'right' })
        await expect(activePage.getByRole('menuitem', { name: /Share with team/i })).toHaveCount(0)
        await activePage.keyboard.press('Escape')
        await sharedRow.click()
        await expect(
          activePage.getByText(/Team can edit|Team read-only|Shared with team/i).first()
        ).toBeVisible({ timeout: 15000 })

        // 3. Project default MCP is readable and checked in Project Settings.
        await d.bridge('navigate', `/${ctx.workspaceSlug}/settings/projects`)
        const settingsScope = activePage.getByRole('dialog').last()
        await expect(settingsScope).toBeVisible({ timeout: 25000 })
        await expect(settingsScope.getByText(project.name, { exact: true }).first()).toBeVisible({
          timeout: 25000
        })
        await settingsScope.getByText(project.name, { exact: true }).first().click()
        const defaultMcpTab = activePage
          .getByRole('tab', { name: 'Default MCP' })
          .or(activePage.getByRole('button', { name: 'Default MCP' }))
        await expect(defaultMcpTab.first()).toBeVisible({ timeout: 15000 })
        await defaultMcpTab.first().click()
        const mcpSwitch = activePage.getByRole('switch', {
          name: new RegExp(mcpServerName, 'i')
        })
        await expect(mcpSwitch).toBeVisible({ timeout: 15000 })
        await expect(mcpSwitch).toHaveAttribute('aria-checked', 'true')

        // 4. Bot memory binding & repo are readable in Bot Settings.
        await d.bridge('navigate', `/${ctx.workspaceSlug}/settings/bot`)
        const picker = activePage.locator('[data-memory-picker]')
        await expect(picker).toBeVisible({ timeout: 25000 })
        const memoryOption = picker.locator(`[data-memory-option="${memoryRepoId}"]`)
        await expect(memoryOption).toBeVisible({ timeout: 15000 })
        await expect(memoryOption).toContainText(memoryRepoName)
        await activePage.keyboard.press('Escape')
      }

      // Reload once so Convex-backed session access reflects the out-of-band server grant.
      await page.reload()
      await waitForRuntimeReady(page)
      await verifyAll(page)

      // Cold restart and verify every piece is still readable.
      const pageAfter = await d.reopenWorkspace({ roost: true, botMode: true })
      await verifyAll(pageAfter)

      expect(d.pageErrors).toEqual([])
      expect(d.reactErrors).toEqual([])
    } catch (error) {
      failed = true
      await d.saveFailureArtifacts('failure-parity-ui')
      throw error
    } finally {
      await d.dispose(failed)
      await ctx.close()
    }
  })
})
