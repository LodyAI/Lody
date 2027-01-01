import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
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
const TOTAL_SESSIONS = Number(process.env.LODY_DAILY_SESSIONS || 2000)
const META_BATCH_SIZE = 250

const TARGET_SESSION_ID = 'daily-target-roost-1'
const PROPOSAL_SESSION_ID = 'daily-proposal-roost-1'
const ARCHIVE_SESSION_ID = 'daily-archive-roost-1'
const TODAY_MARKER = `TodayDailyEntry-${randomUUID().slice(0, 8)}`
const SCHEDULE_TITLE = `DailyAudit-${randomUUID().slice(0, 6)}`
const SCHEDULE_EDITED_TITLE = `${SCHEDULE_TITLE}-Edited`
const PROPOSAL_TITLE = `ProposedDaily-${randomUUID().slice(0, 6)}`
const PROPOSAL_ID = `prop-${randomUUID()}`
const AGENT_NAME = `DailyTestAgent-${randomUUID().slice(0, 6)}`
const AGENT_EDITED_NAME = `${AGENT_NAME}-Edited`
const ROLE_NAME = `DailyTestRole-${randomUUID().slice(0, 6)}`
const MCP_NAME = `daily-test-mcp-${randomUUID().slice(0, 4)}`
const SKILL_NAME = `daily-test-skill-${randomUUID().slice(0, 4)}`

const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::rpc=debug'

test.setTimeout(600000)

interface CheckResult {
  area: string
  step: string
  status: 'ok' | 'fail' | 'skip'
  detail?: unknown
  error?: string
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

async function closeDesktopApp(app: ElectronApplication, quitTimeoutMs = 20000): Promise<void> {
  const child = app.process()
  const timer = setTimeout(() => child.kill('SIGKILL'), quitTimeoutMs)
  try {
    await app.close()
  } finally {
    clearTimeout(timer)
  }
}

async function navigate(page: Page, path: string): Promise<void> {
  await page.evaluate(
    (p) =>
      (
        window as unknown as {
          __LODY_E2E_BRIDGE__: { navigate: (target: string) => unknown }
        }
      ).__LODY_E2E_BRIDGE__.navigate(p),
    path
  )
  await page.waitForTimeout(600)
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`) }).catch(() => undefined)
}

async function dumpVisibleText(page: Page, limit = 1600): Promise<string> {
  return page
    .evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').trim())
    .then((t) => t.slice(0, limit))
    .catch(() => '')
}

async function launchDesktop(args: {
  box: { env: (e: Record<string, string>) => NodeJS.ProcessEnv }
  homeDir: string
  profileDir: string
  xdgStateDir: string
  url: string
  workspaceId: string
  workspaceSlug: string
  email: string
  password: string
  consoleLogPath: string
  signIn: boolean
  onPageError: (m: string) => void
  onConsoleError: (m: string) => void
}): Promise<{ app: ElectronApplication; page: Page }> {
  const localHostPort = await getFreePort()
  const env = args.box.env({
    HOME: args.homeDir,
    XDG_STATE_HOME: args.xdgStateDir,
    LODY_PLATFORM: 'cloud',
    LODY_DESKTOP_APP_SERVER: '1',
    LODY_CLI_RUNTIME: 'rust-strict',
    LODY_E2E: '1',
    LODY_E2E_SHOW_WINDOW: '1',
    LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
    LODY_E2E_SELFHOST_URL: args.url,
    LODY_E2EE_DEV_CUSTODY: '1',
    LODY_APP_SERVER_BIN: appServerBin,
    LODY_RUST_CLI_BIN: rustCliBin,
    LODY_PARITY_RUST_BIN: rustCliBin,
    LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
    LODY_ELECTRON_USER_DATA_DIR: args.profileDir,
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
      '--user-data-dir=' + args.profileDir,
      '--lang=en-US',
      '--disable-background-networking',
      '--no-proxy-server',
      '--use-mock-keychain',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
    ],
    timeout: 90000
  })

  const ctx = app.context()
  ctx.on('weberror', (err) => args.onPageError(err.error().message))
  ctx.on('console', (msg) => {
    const text = msg.text()
    if (msg.type() === 'error') {
      args.onConsoleError(text)
    }
    void appendFile(args.consoleLogPath, `[${msg.type()}] ${text}\n`)
  })

  const page = await app.firstWindow({ timeout: 60000 })
  await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          (
            window as unknown as {
              ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
            }
          ).ipc.invoke('app.getAppServerBridgeStatus')
        ),
      { timeout: 30000 }
    )
    .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

  if (args.signIn) {
    await page.evaluate(
      ({ email, password }) =>
        (
          window as unknown as {
            ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
          }
        ).ipc.invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true }),
      { email: args.email, password: args.password }
    )
    await page.evaluate(
      (wsId) =>
        (
          window as unknown as {
            ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
          }
        ).ipc.invoke('auth.setActive', { organizationId: wsId }),
      args.workspaceId
    )
    await page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'true')
    })
    await page.reload()
  }

  await page.waitForFunction(
    () =>
      (
        window as unknown as {
          __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
        }
      ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
    undefined,
    { timeout: 90000 }
  )
  await navigate(page, `/${args.workspaceSlug}/chat`)
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 60000 })
  return { app, page }
}

test('main desktop cloud daily pages: Today, Schedules (+proposal), Projects, Agents/Machines/MCP/Skills/Roles, Changes/Files/@mention, Sharing/Archive', async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox, readDaemonInfo } =
    await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
  const { Flock } = await import('../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')

  const results: CheckResult[] = []
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  const record = (
    area: string,
    step: string,
    status: 'ok' | 'fail' | 'skip',
    extra?: { detail?: unknown; error?: string }
  ) => {
    const entry: CheckResult = { area, step, status, ...(extra ?? {}) }
    results.push(entry)
    console.log(`[daily] ${area}/${step}: ${status}`, JSON.stringify(extra ?? {}))
  }

  const runCheck = async (area: string, step: string, fn: () => Promise<unknown>) => {
    try {
      const detail = await fn()
      record(area, step, 'ok', detail !== undefined ? { detail } : undefined)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      record(area, step, 'fail', { error: message.slice(0, 800) })
    }
  }

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: true,
    enableDaemonStreamsWs: true,
    seedE2ee: false,
    rustBin: rustCliBin,
    scriptedAcpBin
  })
  const {
    convexUrl: url,
    workspaceId,
    workspaceSlug,
    machineId: primaryMachineId,
    localProjectId,
    agentConfigId,
    agentType,
    testAccount: { email, password, userId }
  } = server.readyInfo
  if (!localProjectId) throw new Error('Expected localProjectId when startDaemon=true')

  const box = createIsolatedE2eeSandbox()
  box.own(server.close)
  const tmpRoot = box.root
  const dataDir = box.dataDir
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const xdgStateDir = join(tmpRoot, 'xdg-state')
  const extraProjectDir = join(tmpRoot, 'daily-extra-project')
  const consoleLogPath = join(tmpRoot, 'console.log')
  await mkdir(homeDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(xdgStateDir, { recursive: true })
  await mkdir(extraProjectDir, { recursive: true })
  await writeFile(join(extraProjectDir, 'HELLO.md'), '# Extra Daily Project\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: extraProjectDir, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: extraProjectDir,
    stdio: 'pipe'
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], {
    cwd: extraProjectDir,
    stdio: 'pipe'
  })
  execFileSync('git', ['add', '.'], { cwd: extraProjectDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: extraProjectDir, stdio: 'pipe' })

  // Add real tracked modification + untracked file in server.projectDir for Changes/Diff/Files/@mention.
  await writeFile(
    join(server.projectDir, 'daily-tracked.ts'),
    'export const version = 1;\nexport const label = "before";\n',
    'utf8'
  )
  execFileSync('git', ['add', 'daily-tracked.ts'], { cwd: server.projectDir, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'add daily-tracked.ts'], {
    cwd: server.projectDir,
    stdio: 'pipe'
  })
  await writeFile(
    join(server.projectDir, 'daily-tracked.ts'),
    'export const version = 2;\nexport const label = "after-daily-diff";\n',
    'utf8'
  )
  await writeFile(
    join(server.projectDir, 'daily-untracked-note.md'),
    '# Daily Untracked Note\nneedle-file-content\n',
    'utf8'
  )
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
  box.own(async () => requests.unsubscribe(observe))

  let app: ElectronApplication | undefined
  let page: Page | undefined
  let failed = false

  try {
    // --- Seed workspace (2,000 sessions default, headline Roost sessions, schedule_proposal notice) ---
    const streamAuth = async () => 'parity-cloud-streams-token'
    const metaStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`
    const primaryProject = {
      kind: 'local',
      localProjectId
    }
    const betaProject = {
      kind: 'local',
      localProjectId: 'proj-daily-beta'
    }
    const gammaProject = {
      kind: 'local',
      localProjectId: 'proj-daily-gamma'
    }

    const writeMetaBatch = async (populate: (flock: InstanceType<typeof Flock>) => void) => {
      const flock = new Flock(`daily-seed-${randomUUID().slice(0, 8)}`)
      const crdt = new streamsFlock.StreamsCrdt({
        streamUrl: metaStreamUrl,
        adapter: streamsFlock.createFlockAdapter(flock),
        snapshotCodec: streamsSnapshotCodec,
        auth: streamAuth
      })
      await crdt.join()
      populate(flock)
      const res = await crdt.sync()
      expect(res.ok, `meta batch sync failed: ${JSON.stringify(res)}`).toBe(true)
      await crdt.close?.()
      flock.free?.()
    }

    const writeSession = (
      flock: InstanceType<typeof Flock>,
      id: string,
      fields: Record<string, unknown>
    ) => {
      const room = `session-${id}`
      flock.set(['e', room], true)
      for (const [k, v] of Object.entries(fields)) {
        flock.set(['m', room, k], v)
      }
    }

    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0) + TOTAL_SESSIONS * 60_000
    await writeMetaBatch((flock) => {
      writeSession(flock, TARGET_SESSION_ID, {
        id: TARGET_SESSION_ID,
        machineId: primaryMachineId,
        userId,
        cliType: 'custom',
        agentType,
        agentConfigId,
        title: 'Daily Target Session',
        titleSource: 'user',
        isArchived: false,
        isPinned: true,
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs + 5000).toISOString(),
        lastMessageAt: baseMs + 5000,
        lastActivityAt: baseMs + 5000,
        lastReadAt: baseMs + 5000,
        status: { type: 'idle' },
        historyBackend: 'roost',
        latestUserMsgId: 'daily-u1',
        lastHandledUserMsgId: 'daily-u1',
        project: primaryProject
      })
      writeSession(flock, PROPOSAL_SESSION_ID, {
        id: PROPOSAL_SESSION_ID,
        machineId: primaryMachineId,
        userId,
        cliType: 'custom',
        agentType,
        agentConfigId,
        title: 'Daily Proposal Session',
        titleSource: 'user',
        isArchived: false,
        isPinned: true,
        createdAt: new Date(baseMs + 10_000).toISOString(),
        updatedAt: new Date(baseMs + 15_000).toISOString(),
        lastMessageAt: baseMs + 15_000,
        lastActivityAt: baseMs + 15_000,
        lastReadAt: baseMs + 15_000,
        status: { type: 'idle' },
        historyBackend: 'roost',
        latestUserMsgId: 'prop-u1',
        lastHandledUserMsgId: 'prop-u1',
        project: primaryProject
      })
      writeSession(flock, ARCHIVE_SESSION_ID, {
        id: ARCHIVE_SESSION_ID,
        machineId: primaryMachineId,
        userId,
        cliType: 'custom',
        agentType,
        agentConfigId,
        title: 'Daily Archived Seed',
        titleSource: 'user',
        isArchived: true,
        isPinned: false,
        createdAt: new Date(baseMs - 10_000).toISOString(),
        updatedAt: new Date(baseMs - 5_000).toISOString(),
        lastMessageAt: baseMs - 5_000,
        lastActivityAt: baseMs - 5_000,
        lastReadAt: baseMs - 5_000,
        status: { type: 'archived' },
        historyBackend: 'roost',
        latestUserMsgId: 'arch-u1',
        lastHandledUserMsgId: 'arch-u1',
        project: primaryProject
      })
    })

    const { request: httpRequest } = await import('node:http')
    const daemonInfo = await readDaemonInfo(server.dataDir)
    const copyHistory = async (sessionId: string, history: Array<Record<string, unknown>>) => {
      const payload = JSON.stringify({
        type: 'session/history-write',
        machineId: primaryMachineId,
        workspaceId,
        sessionId,
        operation: 'copy_history',
        payload: { history }
      })
      const raw = await new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            socketPath: daemonInfo.controlSocketPath,
            path: '/session-control',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
              'x-lody-local-token': daemonInfo.token,
              'x-lody-local-control': '1'
            }
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on('data', (c: Buffer) => chunks.push(c))
            res.on('end', () =>
              resolveReq({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8')
              })
            )
          }
        )
        req.on('error', rejectReq)
        req.write(payload)
        req.end()
      })
      const lines = raw.body.trim().split('\n').filter(Boolean)
      const last =
        lines.length > 0
          ? (JSON.parse(lines.at(-1)!) as {
              success?: boolean
              responses?: Array<{ success?: boolean }>
            })
          : null
      if (
        raw.status !== 200 ||
        !(last?.success === true || last?.responses?.at(-1)?.success === true)
      ) {
        throw new Error(`copy_history failed for ${sessionId}: ${raw.body.slice(0, 600)}`)
      }
    }

    await expect
      .poll(
        async () => {
          try {
            await copyHistory(TARGET_SESSION_ID, [
              {
                id: 'daily-u1',
                role: 'user',
                userId,
                timestamp: new Date(baseMs).toISOString(),
                status: 'handled',
                finished: true,
                fileDiff: [],
                inputConfig: { prompt: 'Daily target session greeting' },
                items: [{ type: 'text', text: 'Daily target session greeting' }]
              },
              {
                id: 'daily-a1',
                role: 'assistant',
                userTurnId: 'daily-u1',
                timestamp: new Date(baseMs + 1000).toISOString(),
                status: 'handled',
                finished: true,
                fileDiff: [{ filePath: 'daily-tracked.ts', add: 2, del: 2 }],
                items: [{ type: 'text', text: 'Daily target reply ready.' }]
              }
            ])
            return 'ok'
          } catch (err) {
            return err instanceof Error ? err.message : String(err)
          }
        },
        { timeout: 30000, intervals: [250, 500, 1000] }
      )
      .toBe('ok')

    await copyHistory(PROPOSAL_SESSION_ID, [
      {
        id: 'prop-u1',
        role: 'user',
        userId,
        timestamp: new Date(baseMs + 10_000).toISOString(),
        status: 'handled',
        finished: true,
        fileDiff: [],
        inputConfig: { prompt: 'Please schedule a daily audit.' },
        items: [{ type: 'text', text: 'Please schedule a daily audit.' }]
      },
      {
        id: 'prop-sys-1',
        role: 'system',
        timestamp: new Date(baseMs + 11_000).toISOString(),
        items: [
          {
            type: 'system_notice',
            itemId: 'prop-item-1',
            name: 'schedule_proposal',
            text: `Proposed schedule: ${PROPOSAL_TITLE}`,
            meta: {
              proposalId: PROPOSAL_ID,
              title: PROPOSAL_TITLE,
              prompt: 'Check repo health daily.',
              rule: { kind: 'daily', hour: 9, minute: 30 },
              destination: { kind: 'new_session' },
              target: {
                machineId: primaryMachineId,
                agentConfigId
              }
            }
          }
        ]
      }
    ])

    await copyHistory(ARCHIVE_SESSION_ID, [
      {
        id: 'arch-u1',
        role: 'user',
        userId,
        timestamp: new Date(baseMs - 10_000).toISOString(),
        status: 'handled',
        finished: true,
        fileDiff: [],
        inputConfig: { prompt: 'Archived test session content.' },
        items: [{ type: 'text', text: 'Archived test session content.' }]
      }
    ])

    const extraCount = Math.max(0, TOTAL_SESSIONS - 3)
    const nowBaseMs = Date.UTC(2026, 11, 1, 0, 0, 0)
    for (let start = 0; start < extraCount; start += META_BATCH_SIZE) {
      const end = Math.min(extraCount, start + META_BATCH_SIZE)
      await writeMetaBatch((flock) => {
        for (let i = start; i < end; i += 1) {
          const pad = String(i).padStart(4, '0')
          const ts = nowBaseMs + i * 60_000
          const isArchived = i % 20 === 0
          const project = i % 3 === 0 ? primaryProject : i % 3 === 1 ? betaProject : gammaProject
          writeSession(flock, `daily-s-${pad}`, {
            id: `daily-s-${pad}`,
            machineId: primaryMachineId,
            userId,
            cliType: 'custom',
            agentType,
            agentConfigId,
            title: `Bulk Session ${pad}`,
            titleSource: 'user',
            isArchived,
            isPinned: false,
            createdAt: new Date(ts - 5000).toISOString(),
            updatedAt: new Date(ts).toISOString(),
            lastMessageAt: ts,
            lastActivityAt: ts,
            lastReadAt: ts,
            status: { type: isArchived ? 'archived' : 'idle' },
            historyBackend: i % 2 === 0 ? 'roost' : 'loro',
            latestUserMsgId: 'seed-0',
            lastHandledUserMsgId: 'seed-0',
            project
          })
        }
      })
    }

    // --- Launch desktop #1 ---
    const launched = await launchDesktop({
      box,
      homeDir,
      profileDir,
      xdgStateDir,
      url,
      workspaceId,
      workspaceSlug,
      email,
      password,
      consoleLogPath,
      signIn: true,
      onPageError: (m) => pageErrors.push(m),
      onConsoleError: (m) => consoleErrors.push(m)
    })
    app = launched.app
    page = launched.page

    // Mock OS directory picker for adding a local project.
    await app.evaluate(async ({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] })
    }, extraProjectDir)

    const closeSettingsModal = async () => {
      for (let i = 0; i < 3; i += 1) {
        const dialog = page!.getByRole('dialog').first()
        if (!(await dialog.isVisible().catch(() => false))) return
        const closeBtn = dialog
          .locator('button[aria-label*="close" i], button[aria-label*="dismiss" i]')
          .first()
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click().catch(() => undefined)
        } else {
          await page!.keyboard.press('Escape').catch(() => undefined)
        }
        await page!.waitForTimeout(300)
      }
    }

    // --- 1. TODAY ---
    await runCheck('today', 'open_and_edit', async () => {
      await navigate(page!, `/${workspaceSlug}/today`)
      await page!.waitForTimeout(1500)
      await shot(page!, '01-today-open')
      const placeholder = page!.getByText(/Write something/i).first()
      await expect(placeholder).toBeVisible({ timeout: 20000 })
      await placeholder.click()
      await page!.waitForTimeout(400)
      await page!.keyboard.type(TODAY_MARKER)
      await page!.waitForTimeout(1500)
      await expect(page!.getByText(TODAY_MARKER, { exact: false }).first()).toBeVisible({
        timeout: 10000
      })
      await shot(page!, '01-today-edited')
      // Try linking a session via @ mention inside Today (click inside the popup, not sidebar!).
      await page!.keyboard.press('Enter')
      await page!.waitForTimeout(250)
      await page!.keyboard.type('@Daily Target')
      await page!.waitForTimeout(900)
      const mentionOption = page!
        .locator('[role="listbox"] *, [role="option"], [data-slot*="mention"] *')
        .filter({ hasText: /Daily Target Session/i })
        .first()
      let linkedSession = false
      if (await mentionOption.isVisible({ timeout: 3000 }).catch(() => false)) {
        await mentionOption.click()
        await page!.waitForTimeout(1200)
        linkedSession = true
      }
      await shot(page!, '01-today-linked')
      return { linkedSession, text: await dumpVisibleText(page!, 500) }
    })

    // --- 2. SCHEDULES ---
    await runCheck('schedules', 'open_create_edit_toggle_delete', async () => {
      await navigate(page!, `/${workspaceSlug}/schedules`)
      await page!.waitForTimeout(1500)
      await shot(page!, '02-schedules-open')
      const createBtn = page!
        .getByRole('button', { name: /new schedule|create schedule|add schedule|\+ new/i })
        .first()
      await expect(createBtn).toBeVisible({ timeout: 15000 })
      await createBtn.click()
      await page!.waitForTimeout(500)
      const titleInput = page!
        .locator(
          'input[placeholder*="title" i], input[placeholder*="name" i], [role="dialog"] input'
        )
        .first()
      await expect(titleInput).toBeVisible({ timeout: 10000 })
      await titleInput.fill(SCHEDULE_TITLE)
      const promptInput = page!
        .locator('textarea, [role="dialog"] [contenteditable="true"]')
        .first()
      if (await promptInput.isVisible().catch(() => false)) {
        await promptInput.fill('Run daily status check')
      }
      const saveBtn = page!
        .getByRole('button', { name: /^create$|^save$|^create schedule$|^save schedule$/i })
        .last()
      await saveBtn.click()
      await page!.waitForTimeout(1500)
      await expect(page!.getByText(SCHEDULE_TITLE, { exact: false }).first()).toBeVisible({
        timeout: 15000
      })
      await shot(page!, '02-schedules-created')

      // Click the created schedule to open detail, edit title, toggle pause/enable.
      await page!.getByText(SCHEDULE_TITLE, { exact: false }).first().click()
      await page!.waitForTimeout(800)
      await shot(page!, '02-schedules-detail')
      const editBtn = page!.getByRole('button', { name: /^edit$/i }).first()
      let edited = false
      if (await editBtn.isVisible().catch(() => false)) {
        await editBtn.click()
        await page!.waitForTimeout(400)
        const editInputs = page!.locator('input')
        const cnt = await editInputs.count()
        for (let i = 0; i < cnt; i += 1) {
          const inp = editInputs.nth(i)
          const val = await inp.inputValue().catch(() => '')
          if (val.includes(SCHEDULE_TITLE)) {
            await inp.fill(SCHEDULE_EDITED_TITLE)
            const saveEdit = page!.getByRole('button', { name: /^save$/i }).last()
            await saveEdit.click()
            await page!.waitForTimeout(1200)
            edited = await page!
              .getByText(SCHEDULE_EDITED_TITLE, { exact: false })
              .first()
              .isVisible({ timeout: 5000 })
              .catch(() => false)
            break
          }
        }
      }
      const pauseToggle = page!
        .getByRole('switch')
        .or(page!.getByRole('button', { name: /pause|disable|resume|enable/i }))
        .first()
      let toggled = false
      if (await pauseToggle.isVisible().catch(() => false)) {
        await pauseToggle.click()
        await page!.waitForTimeout(800)
        toggled = true
      }
      const hasDeleteControl = await page!
        .getByRole('button', { name: /delete/i })
        .first()
        .isVisible()
        .catch(() => false)
      return { edited, toggled, hasDeleteControl, text: await dumpVisibleText(page!, 600) }
    })

    await runCheck('schedules', 'accept_proposal', async () => {
      await navigate(page!, `/${workspaceSlug}/sessions/${PROPOSAL_SESSION_ID}`)
      await expect(
        page!.locator(`[data-window-session-stream-ready="${PROPOSAL_SESSION_ID}"]`)
      ).toBeVisible({ timeout: 30000 })
      await page!.waitForTimeout(1000)
      await shot(page!, '02-proposal-session')
      const textBefore = await dumpVisibleText(page!, 1000)
      const createBtn = page!
        .locator('[data-conversation-scroll-engine]')
        .getByRole('button', { name: /^Create$/i })
        .first()
      await expect(createBtn).toBeVisible({ timeout: 15000 })
      await createBtn.click()
      await page!.waitForTimeout(2500)
      await shot(page!, '02-proposal-after-accept')
      const textAfter = await dumpVisibleText(page!, 1000)
      await navigate(page!, `/${workspaceSlug}/schedules`)
      await page!.waitForTimeout(1500)
      const visibleInSchedules = await page!
        .getByText(PROPOSAL_TITLE, { exact: false })
        .first()
        .isVisible({ timeout: 10000 })
        .catch(() => false)
      await shot(page!, '02-schedules-after-proposal')
      if (!visibleInSchedules) {
        throw new Error(
          `Proposed schedule ${PROPOSAL_TITLE} not created in Schedules. textAfter=${textAfter.slice(-240)}`
        )
      }
      return { textBefore, textAfter, visibleInSchedules }
    })

    // --- 3. PROJECTS ---
    await runCheck('projects', 'list_add_and_settings', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/projects`)
      await page!.waitForTimeout(1500)
      await shot(page!, '03-projects-open')
      const initialText = await dumpVisibleText(page!, 1000)
      const addBtn = page!.getByRole('button', { name: /add project/i }).first()
      let menuItems: string[] = []
      let added = false
      if (await addBtn.isVisible().catch(() => false)) {
        await addBtn.click()
        await page!.waitForTimeout(500)
        menuItems = await page!.evaluate(() =>
          Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) =>
            (el.textContent || '').trim()
          )
        )
        const folderItem = page!.getByRole('menuitem', { name: /add a folder/i }).first()
        if (await folderItem.isVisible({ timeout: 3000 }).catch(() => false)) {
          await folderItem.click()
          await page!.waitForTimeout(1500)
          const confirmBtn = page!
            .getByRole('dialog')
            .last()
            .getByRole('button', { name: /^add$|^add project$|^open$|^create$|^save$|^choose/i })
            .last()
          if (await confirmBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
            await confirmBtn.click()
            await page!.waitForTimeout(1500)
          }
        }
        added = await page!
          .getByText('daily-extra-project', { exact: false })
          .first()
          .isVisible({ timeout: 10000 })
          .catch(() => false)
      }
      await shot(page!, '03-projects-after-add')
      // Click primary project to inspect its settings + Skills tab.
      const primaryName = basename(server.projectDir)
      const projRow = page!.getByRole('dialog').getByText(primaryName, { exact: false }).first()
      let openedSettings = false
      if (await projRow.isVisible().catch(() => false)) {
        await projRow.click()
        await page!.waitForTimeout(800)
        openedSettings = true
      }
      await shot(page!, '03-project-settings')
      const skillsTab = page!.getByRole('tab', { name: /skills/i }).first()
      let skillsVisible = false
      if (await skillsTab.isVisible().catch(() => false)) {
        await skillsTab.click()
        await page!.waitForTimeout(800)
        skillsVisible = true
        await shot(page!, '04-project-skills')
      }
      return {
        menuItems,
        added,
        openedSettings,
        skillsVisible,
        initialText: initialText.slice(0, 700),
        afterText: await dumpVisibleText(page!, 700)
      }
    })

    // --- 4. AGENT CONFIGS, MACHINES, MCP, ROLES ---
    await runCheck('settings', 'machines_online_status', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/machines`)
      await page!.waitForTimeout(1500)
      await shot(page!, '04-machines')
      return { text: await dumpVisibleText(page!, 900) }
    })

    await runCheck('settings', 'agents_page_and_crud', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/agents`)
      await page!.waitForTimeout(1500)
      const remoteTab = page!
        .getByRole('dialog')
        .getByText('Lody Selfhost Dev Machine', { exact: false })
        .first()
      if (await remoteTab.isVisible().catch(() => false)) {
        await remoteTab.click()
        await page!.waitForTimeout(800)
      }
      await shot(page!, '04-agents-open')
      const before = await dumpVisibleText(page!, 900)
      const addBtn = page!.getByRole('button', { name: /add provider/i }).first()
      let addClicked = false
      if (await addBtn.isVisible().catch(() => false)) {
        await addBtn.click()
        await page!.waitForTimeout(800)
        addClicked = true
        await shot(page!, '04-agents-dialog')
        await page!.keyboard.press('Escape').catch(() => undefined)
        await page!.waitForTimeout(300)
      }
      return { addClicked, before }
    })

    await runCheck('settings', 'mcp_page', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/mcp`)
      await page!.waitForTimeout(1500)
      const addBtn = page!.getByRole('button', { name: /add server/i }).first()
      let addServerDialogOpened = false
      if (await addBtn.isVisible().catch(() => false)) {
        await addBtn.click()
        await page!.waitForTimeout(600)
        addServerDialogOpened = true
        await shot(page!, '04-mcp-dialog')
        await page!.keyboard.press('Escape').catch(() => undefined)
        await page!.waitForTimeout(300)
      }
      await shot(page!, '04-mcp')
      return { addServerDialogOpened, text: await dumpVisibleText(page!, 900) }
    })

    await runCheck('settings', 'agent_roles_page', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/agent-roles`)
      await page!.waitForTimeout(1500)
      const addBtn = page!.getByRole('button', { name: /add role/i }).first()
      let addRoleDialogOpened = false
      let roleSaved = false
      if (await addBtn.isVisible().catch(() => false)) {
        await addBtn.click()
        await page!.waitForTimeout(600)
        addRoleDialogOpened = true
        await shot(page!, '04-roles-dialog')
        const nameInput = page!
          .locator('[role="dialog"] input[placeholder*="name" i], [role="dialog"] input')
          .first()
        if (await nameInput.isVisible().catch(() => false)) {
          await nameInput.fill(ROLE_NAME)
          const saveBtn = page!
            .locator('[role="dialog"]')
            .last()
            .getByRole('button', { name: /^save$|^create$|^add role$/i })
            .last()
          if (await saveBtn.isVisible().catch(() => false)) {
            await saveBtn.click()
            await page!.waitForTimeout(1000)
            roleSaved = await page!
              .getByText(ROLE_NAME, { exact: false })
              .first()
              .isVisible({ timeout: 5000 })
              .catch(() => false)
          }
        }
        await page!.keyboard.press('Escape').catch(() => undefined)
        await page!.waitForTimeout(300)
      }
      await shot(page!, '04-roles')
      return { addRoleDialogOpened, roleSaved, text: await dumpVisibleText(page!, 900) }
    })

    await runCheck('shares', 'open_and_verify', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/shares`)
      await page!.waitForTimeout(1500)
      await shot(page!, '06-shares')
      const text = await dumpVisibleText(page!, 900)
      const crashed = /This part couldn't be shown|TypeError:/i.test(text)
      if (crashed) throw new Error(`Shares page crashed: ${text.slice(-300)}`)
      return { crashed, text }
    })

    // Close the Settings modal before navigating to session / archive!
    await closeSettingsModal()

    // --- 5. CODE CHANGES, DIFF, FILE TREE, @ MENTION ---
    await runCheck('files', 'changes_diff_tree_and_mention', async () => {
      await navigate(page!, `/${workspaceSlug}/sessions/${TARGET_SESSION_ID}`)
      await expect(
        page!.locator(`[data-window-session-stream-ready="${TARGET_SESSION_ID}"]`)
      ).toBeVisible({ timeout: 30000 })
      await page!.waitForTimeout(1000)

      await shot(page!, '05-session-before-panel')
      const buttons = await page!.evaluate(() =>
        Array.from(
          document.querySelectorAll('header button, [role="tablist"] button, button[aria-label]')
        )
          .slice(0, 40)
          .map((b) => ({
            text: (b.textContent || '').trim().slice(0, 40),
            aria: b.getAttribute('aria-label'),
            title: b.getAttribute('title')
          }))
      )

      // Test @ file mention in composer.
      const composer = page!.locator(COMPOSER_SELECTOR).first()
      await composer.click()
      await composer.fill('@daily-tracked')
      await page!.waitForTimeout(1500)
      await shot(page!, '05-at-mention')
      const mentionVisible = await page!
        .getByText('daily-tracked.ts', { exact: false })
        .first()
        .isVisible({ timeout: 5000 })
        .catch(() => false)
      await composer.fill('')

      // Check Changes / Files tabs (open right panel via Ctrl+Alt+B / Toggle Files and Changes Sidebar).
      const changesTab = page!.getByRole('tab', { name: /changes|diff/i }).first()
      if (!(await changesTab.isVisible().catch(() => false))) {
        const rightToggle = page!
          .getByRole('button', { name: /toggle files|files and changes/i })
          .first()
        if (await rightToggle.isVisible().catch(() => false)) {
          await rightToggle.click()
        } else {
          await page!.keyboard.press('Control+Alt+b')
        }
        await page!.waitForTimeout(1200)
      }
      // Click All Changes button inside the right side panel and inspect diff!
      const allChangesBtn = page!.getByRole('button', { name: /all changes/i }).first()
      let changesVisible = false
      let diffVisible = false
      if (await allChangesBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
        await allChangesBtn.click()
        await page!.waitForTimeout(2000)
        changesVisible = await page!
          .getByText('daily-tracked.ts', { exact: false })
          .first()
          .isVisible({ timeout: 8000 })
          .catch(() => false)
        await shot(page!, '05-changes-diff')
        diffVisible = await page!
          .getByText('after-daily-diff', { exact: false })
          .first()
          .isVisible({ timeout: 5000 })
          .catch(() => false)
      }
      // Open a new tab in the right panel (`+`) and open Files tree!
      const openFiles = async () => {
        const directFiles = page!.getByRole('button', { name: /^files$/i }).first()
        if (await directFiles.isVisible().catch(() => false)) {
          await directFiles.click()
          return true
        }
        const addTabBtn = page!
          .locator(
            'button[aria-label*="new tab" i], button[aria-label*="add panel" i], button[aria-label*="open panel" i]'
          )
          .first()
        if (await addTabBtn.isVisible().catch(() => false)) {
          await addTabBtn.click()
          await page!.waitForTimeout(500)
          const filesItem = page!
            .getByRole('menuitem', { name: /^files$/i })
            .or(page!.getByRole('button', { name: /^files$/i }))
            .first()
          if (await filesItem.isVisible().catch(() => false)) {
            await filesItem.click()
            return true
          }
        }
        return false
      }
      let filesVisible = false
      if (await openFiles()) {
        await page!.waitForTimeout(2000)
        filesVisible = await page!
          .getByText('daily-untracked-note.md', { exact: false })
          .first()
          .isVisible({ timeout: 8000 })
          .catch(() => false)
        await shot(page!, '05-files-tree')
      }
      const panelText = await page!
        .evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(-600))
        .catch(() => '')
      return { mentionVisible, changesVisible, diffVisible, filesVisible, panelText }
    })

    // --- 6. ARCHIVE ---
    await runCheck('archive', 'open_and_verify', async () => {
      await navigate(page!, `/${workspaceSlug}/archive`)
      await page!.waitForTimeout(1500)
      await shot(page!, '06-archive')
      const hasSeededArchive = await page!
        .getByText('Daily Archived Seed', { exact: false })
        .first()
        .isVisible({ timeout: 10000 })
        .catch(() => false)
      return { hasSeededArchive, text: await dumpVisibleText(page!, 900) }
    })

    // --- 7. RESTART & VERIFY PERSISTENCE ---
    await closeDesktopApp(app)
    app = undefined
    page = undefined

    const relaunched = await launchDesktop({
      box,
      homeDir,
      profileDir,
      xdgStateDir,
      url,
      workspaceId,
      workspaceSlug,
      email,
      password,
      consoleLogPath,
      signIn: false,
      onPageError: (m) => pageErrors.push(m),
      onConsoleError: (m) => consoleErrors.push(m)
    })
    app = relaunched.app
    page = relaunched.page

    await runCheck('today', 'persists_after_restart', async () => {
      await navigate(page!, `/${workspaceSlug}/today`)
      await page!.waitForTimeout(1500)
      const persisted = await page!
        .getByText(TODAY_MARKER, { exact: false })
        .first()
        .isVisible({ timeout: 15000 })
        .catch(() => false)
      await shot(page!, '07-today-after-restart')
      return { persisted, text: await dumpVisibleText(page!, 400) }
    })

    await runCheck('schedules', 'persists_after_restart', async () => {
      await navigate(page!, `/${workspaceSlug}/schedules`)
      await page!.waitForTimeout(1500)
      const hasCreated = await page!
        .getByText(SCHEDULE_TITLE, { exact: false })
        .first()
        .isVisible({ timeout: 10000 })
        .catch(() => false)
      const hasProposed = await page!
        .getByText(PROPOSAL_TITLE, { exact: false })
        .first()
        .isVisible({ timeout: 10000 })
        .catch(() => false)
      await shot(page!, '07-schedules-after-restart')
      return { hasCreated, hasProposed, text: await dumpVisibleText(page!, 600) }
    })

    await runCheck('archive', 'persists_after_restart', async () => {
      await navigate(page!, `/${workspaceSlug}/archive`)
      await page!.waitForTimeout(1500)
      const hasSeededArchive = await page!
        .getByText('Daily Archived Seed', { exact: false })
        .first()
        .isVisible({ timeout: 10000 })
        .catch(() => false)
      return { hasSeededArchive }
    })

    const report = {
      params: {
        TOTAL_SESSIONS,
        SCHEDULE_TITLE,
        PROPOSAL_TITLE,
        TODAY_MARKER,
        AGENT_NAME,
        ROLE_NAME,
        MCP_NAME,
        SKILL_NAME
      },
      results,
      pageErrors,
      consoleErrors: consoleErrors.slice(0, 60)
    }
    const reportPath = test.info().outputPath('daily-pages-report.json')
    await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8')
    console.log('[daily] REPORT SAVED:', reportPath)
    console.log(
      '[daily] SUMMARY:',
      JSON.stringify(
        results.map((r) => ({ area: r.area, step: r.step, status: r.status, error: r.error }))
      )
    )
  } catch (error) {
    failed = true
    if (existsSync(join(dataDir, 'logs'))) {
      await cp(join(dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true }).catch(
        () => undefined
      )
    }
    if (existsSync(consoleLogPath)) {
      await cp(consoleLogPath, test.info().outputPath('console.log')).catch(() => undefined)
    }
    throw error
  } finally {
    if (app) {
      await closeDesktopApp(app).catch((err) => {
        if (!failed) throw err
      })
    }
    await box.close().catch((err) => {
      if (!failed) throw err
    })
    if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    } else if (failed) {
      console.log('[daily] preserved temp root:', tmpRoot)
    }
  }
})
