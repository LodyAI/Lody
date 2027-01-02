import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  test,
  expect,
  _electron,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import { getCaseRng, resolveLocalCliHostEnv } from './lib/host-endpoint.mts'
import { createSeededRng, deriveCaseSeed, resolveRoundSeed } from './lib/rng.mts'
import { closeDesktopApp } from './lib/cloud-fixture.mts'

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
const dailySpecRng = createSeededRng(
  deriveCaseSeed(resolveRoundSeed(), 'main-desktop-cloud-daily-pages.spec.ts')
)
const TODAY_MARKER = `TodayDailyEntry-${dailySpecRng.uuid().slice(0, 8)}`
const SCHEDULE_TITLE = `DailyAudit-${dailySpecRng.uuid().slice(0, 6)}`
const SCHEDULE_EDITED_TITLE = `${SCHEDULE_TITLE}-Edited`
const PROPOSAL_TITLE = `ProposedDaily-${dailySpecRng.uuid().slice(0, 6)}`
const PROPOSAL_ID = `prop-${dailySpecRng.uuid()}`
const AGENT_NAME = `DailyTestAgent-${dailySpecRng.uuid().slice(0, 6)}`
const AGENT_EDITED_NAME = `${AGENT_NAME}-Edited`
const ROLE_NAME = `DailyTestRole-${dailySpecRng.uuid().slice(0, 6)}`
const ROLE_EDITED_NAME = `${ROLE_NAME}-Edited`
const MCP_NAME = `daily-test-mcp-${dailySpecRng.uuid().slice(0, 4)}`
const MCP_EDITED_NAME = `${MCP_NAME}-edited`
const SKILL_NAME = `daily-test-skill-${dailySpecRng.uuid().slice(0, 4)}`
const NEW_ATT_MARKER = `daily-new-att-${dailySpecRng.uuid().slice(0, 8)}`
const NEW_PROJ_MARKER = `daily-new-proj-${dailySpecRng.uuid().slice(0, 8)}`

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

function makeSolidPng(r: number, g: number, b: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const idat = deflateSync(Buffer.from([0, r, g, b]))
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function readAcpPromptStarts(logPath: string, marker: string): Promise<number> {
  const raw = await readFile(logPath, 'utf8').catch(() => '')
  let count = 0
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const ev = JSON.parse(line) as { event?: string; marker?: string; mode?: string }
      if (ev.event === 'prompt-start' && ev.marker === marker && ev.mode !== 'title') count += 1
    } catch {
      // ignore malformed line
    }
  }
  return count
}

const RUST_LOG_FILTER =
  'warn,lody_diagnostics::pipeline=debug,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::rpc=debug'

test.setTimeout(600000)

interface CheckResult {
  area: string
  step: string
  status: 'ok' | 'fail' | 'skip'
  detail?: unknown
  error?: string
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
  const env = args.box.env({
    HOME: args.homeDir,
    XDG_STATE_HOME: args.xdgStateDir,
    LODY_PLATFORM: 'cloud',
    LODY_DESKTOP_APP_SERVER: '1',
    LODY_CLI_RUNTIME: 'rust-strict',
    LODY_E2E: '1',
    LODY_E2E_SHOW_WINDOW: '1',
    ...resolveLocalCliHostEnv(),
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
    machineName: rawMachineName,
    localProjectId,
    agentConfigId,
    agentType,
    testAccount: { email, password, userId }
  } = server.readyInfo
  const machineName = rawMachineName || primaryMachineId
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
  await mkdir(join(server.projectDir, '.agents', 'skills', SKILL_NAME), { recursive: true })
  await writeFile(
    join(server.projectDir, '.agents', 'skills', SKILL_NAME, 'SKILL.md'),
    `---\nname: ${SKILL_NAME}\ndescription: Synthetic skill for daily pages E2E\n---\n\n# ${SKILL_NAME}\n`,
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
      const flock = new Flock(`daily-seed-${getCaseRng(test.info()).uuid().slice(0, 8)}`)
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

      // Click the created schedule to open detail, edit title inline, save, toggle pause/enable.
      await page!.getByText(SCHEDULE_TITLE, { exact: false }).first().click()
      await page!.waitForTimeout(800)
      await shot(page!, '02-schedules-detail')
      let edited = false
      const detailDialog = page!.getByRole('dialog').last()
      const detailInputs = detailDialog.locator('input, textarea')
      const inputCount = await detailInputs.count()
      for (let i = 0; i < inputCount; i += 1) {
        const inp = detailInputs.nth(i)
        const val = await inp.inputValue().catch(() => '')
        if (val.includes(SCHEDULE_TITLE)) {
          await inp.fill(SCHEDULE_EDITED_TITLE)
          edited = true
          break
        }
      }
      if (!edited) {
        const titleBtn = detailDialog.getByText(SCHEDULE_TITLE, { exact: true }).last()
        if (await titleBtn.isVisible().catch(() => false)) {
          await titleBtn.click()
          await page!.waitForTimeout(300)
          const activeInp = detailDialog.locator('input:focus, textarea:focus').first()
          if (await activeInp.isVisible().catch(() => false)) {
            await activeInp.fill(SCHEDULE_EDITED_TITLE)
            edited = true
          }
        }
      }
      if (edited) {
        const saveScheduleBtn = detailDialog.getByRole('button', { name: /save schedule/i }).last()
        await expect(saveScheduleBtn).toBeVisible({ timeout: 5000 })
        await saveScheduleBtn.click()
        await page!.waitForTimeout(1500)
        await shot(page!, '02-schedules-edited')
      }
      const pauseToggle = detailDialog
        .getByRole('switch')
        .or(page!.getByRole('button', { name: /pause|disable|resume|enable/i }))
        .first()
      let toggled = false
      if (await pauseToggle.isVisible().catch(() => false)) {
        await pauseToggle.click()
        await page!.waitForTimeout(800)
        toggled = true
      }
      await page!.keyboard.press('Escape').catch(() => undefined)
      await page!.waitForTimeout(400)
      const visibleEdited = await page!
        .getByText(SCHEDULE_EDITED_TITLE, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!edited || !visibleEdited) {
        throw new Error(`Schedule edit failed: edited=${edited} visibleEdited=${visibleEdited}`)
      }
      return { edited, visibleEdited, toggled, text: await dumpVisibleText(page!, 600) }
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
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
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
    await runCheck('projects', 'add_local_folder_and_skills', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/projects`)
      await page!.waitForTimeout(1500)
      await shot(page!, '03-projects-open')
      const addBtn = page!.getByRole('button', { name: /add project/i }).first()
      await expect(addBtn).toBeVisible({ timeout: 10000 })
      await addBtn.click()
      await page!.waitForTimeout(500)
      const menuItems = await page!.evaluate(() =>
        Array.from(document.querySelectorAll('[role="menuitem"]')).map((el) =>
          (el.textContent || '').trim()
        )
      )
      const folderItem = page!.getByRole('menuitem', { name: /add a folder/i }).first()
      await expect(folderItem).toBeVisible({ timeout: 5000 })
      await folderItem.click()
      await page!.waitForTimeout(600)
      // Step 1 of wizard: Choose a machine -> backend-reported machineName.
      const chooseMachineDialog = page!.getByRole('dialog').last()
      await shot(page!, '03-projects-choose-machine')
      const remoteMachineChoice = chooseMachineDialog
        .getByText(machineName, { exact: false })
        .first()
      if (await remoteMachineChoice.isVisible({ timeout: 4000 }).catch(() => false)) {
        await remoteMachineChoice.click()
        await page!.waitForTimeout(1000)
      }
      await shot(page!, '03-projects-folder-browser')
      // Step 2: click "Edit path" pencil button (NOT "Search folders"!), enter extraProjectDir, then click Add.
      const pickerDialog = page!.getByRole('dialog').last()
      const editPathBtn = pickerDialog.getByRole('button', { name: /edit path/i }).first()
      await expect(editPathBtn).toBeVisible({ timeout: 5000 })
      await editPathBtn.click()
      await page!.waitForTimeout(300)
      const pathInput = pickerDialog.locator('input:not([placeholder*="search" i])').first()
      await expect(pathInput).toBeVisible({ timeout: 5000 })
      await pathInput.fill(extraProjectDir)
      await page!.keyboard.press('Enter')
      const extraFolderName = basename(extraProjectDir)
      await expect(pickerDialog.getByText(extraFolderName, { exact: false }).first()).toBeVisible({
        timeout: 10000
      })
      await shot(page!, '03-projects-folder-selected')
      const confirmBtn = pickerDialog.getByRole('button', { name: /^add$/i }).last()
      await expect(confirmBtn).toBeEnabled({ timeout: 5000 })
      await confirmBtn.click()
      await expect(page!.locator('[data-lody-dialog-content]')).toHaveCount(1, { timeout: 10000 })
      await page!.waitForTimeout(800)
      await shot(page!, '03-projects-after-add')
      const settingsDialog = page!
        .locator('[data-lody-dialog-content]')
        .filter({ hasText: 'Projects' })
        .first()
      const added = await settingsDialog
        .getByText('daily-extra-project', { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      // Open primary project settings -> Skills tab.
      const primaryName = basename(server.projectDir)
      const exactProjText = settingsDialog
        .getByText(primaryName, { exact: true })
        .locator('visible=true')
        .first()
      let openedSettings = false
      let skillsVisible = false
      let seededSkillVisible = false
      if (await exactProjText.isVisible().catch(() => false)) {
        await exactProjText.click()
        await page!.waitForTimeout(1000)
        openedSettings = true
      }
      await shot(page!, '03-project-settings')
      const skillsTab = page!
        .getByRole('tab', { name: /skills/i })
        .or(page!.getByRole('button', { name: /^skills$/i }))
        .first()
      if (await skillsTab.isVisible({ timeout: 5000 }).catch(() => false)) {
        await skillsTab.click()
        await page!.waitForTimeout(2500)
        skillsVisible = true
        seededSkillVisible = await page!
          .getByText(SKILL_NAME, { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 10000 })
          .then(() => true)
          .catch(() => false)
        await shot(page!, '04-project-skills')
      }
      const skillsText = await dumpVisibleText(page!, 900)
      if (!added || !openedSettings || !skillsVisible) {
        const dialogDebug = await settingsDialog
          .evaluate((el) => (el.textContent || '').replace(/\s+/g, ' ').slice(0, 400))
          .catch(() => '')
        throw new Error(
          `Projects check incomplete: primaryName=${primaryName} added=${added} openedSettings=${openedSettings} skillsVisible=${skillsVisible} seededSkillVisible=${seededSkillVisible} dialog=${dialogDebug}`
        )
      }
      return {
        menuItems,
        added,
        openedSettings,
        skillsVisible,
        seededSkillVisible,
        skillsText: skillsText.slice(-400)
      }
    })

    // --- 4. AGENT CONFIGS, MACHINES, MCP, ROLES ---
    await runCheck('settings', 'machines_online_status', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/machines`)
      await page!.waitForTimeout(1500)
      await shot(page!, '04-machines')
      return { text: await dumpVisibleText(page!, 900) }
    })

    await runCheck('settings', 'agents_add_and_edit', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/agents`)
      await page!.waitForTimeout(1500)
      const remoteTab = page!
        .getByRole('dialog')
        .first()
        .getByText(machineName, { exact: false })
        .first()
      if (await remoteTab.isVisible().catch(() => false)) {
        await remoteTab.click()
        await page!.waitForTimeout(800)
      }
      const addBtn = page!.getByRole('button', { name: /add provider/i }).first()
      await expect(addBtn).toBeVisible({ timeout: 10000 })
      await addBtn.click()
      await page!.waitForTimeout(800)
      const agentDialog = page!.getByRole('dialog').last()
      const customItem = agentDialog.getByText('Custom command', { exact: true }).first()
      await expect(customItem).toBeVisible({ timeout: 5000 })
      await customItem.click()
      await page!.waitForTimeout(500)
      const nameInput = agentDialog.getByPlaceholder(/enter configuration name/i).first()
      await expect(nameInput).toBeVisible({ timeout: 5000 })
      await nameInput.fill(AGENT_NAME)
      const cmdInput = agentDialog.locator('#custom-acp-command').first()
      await expect(cmdInput).toBeVisible({ timeout: 5000 })
      await cmdInput.fill(scriptedAcpBin)
      await shot(page!, '04-agents-add-filled')
      const createBtn = agentDialog.getByRole('button', { name: /^create$/i }).last()
      await expect(createBtn).toBeEnabled({ timeout: 10000 })
      await createBtn.click()
      await page!.waitForTimeout(1500)
      await shot(page!, '04-agents-after-add')
      await expect(
        page!.getByRole('dialog').first().getByText(AGENT_NAME, { exact: false }).first()
      ).toBeVisible({ timeout: 15000 })
      // Edit AGENT_NAME -> AGENT_EDITED_NAME.
      const row = page!.getByRole('dialog').first().getByText(AGENT_NAME, { exact: false }).first()
      await row.click()
      await page!.waitForTimeout(800)
      const editDialog = page!.getByRole('dialog').last()
      const editNameInput = editDialog.locator('input').first()
      await expect(editNameInput).toBeVisible({ timeout: 5000 })
      // Find the input holding AGENT_NAME.
      const eInputs = editDialog.locator('input')
      const eCount = await eInputs.count()
      let filledEdit = false
      for (let i = 0; i < eCount; i += 1) {
        const inp = eInputs.nth(i)
        const val = await inp.inputValue().catch(() => '')
        if (val === AGENT_NAME) {
          await inp.fill(AGENT_EDITED_NAME)
          filledEdit = true
          break
        }
      }
      if (!filledEdit) throw new Error(`Could not find Name input with ${AGENT_NAME}`)
      const saveBtn = editDialog.getByRole('button', { name: /^save$/i }).last()
      await expect(saveBtn).toBeEnabled({ timeout: 5000 })
      await saveBtn.click()
      await page!.waitForTimeout(1500)
      await expect(
        page!.getByRole('dialog').first().getByText(AGENT_EDITED_NAME, { exact: false }).first()
      ).toBeVisible({ timeout: 15000 })
      await shot(page!, '04-agents-after-edit')
      return { added: true, edited: true }
    })

    await runCheck('settings', 'mcp_add_and_edit', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/mcp`)
      await page!.waitForTimeout(1500)
      const addBtn = page!.getByRole('button', { name: /add server/i }).first()
      await expect(addBtn).toBeVisible({ timeout: 10000 })
      await addBtn.click()
      await page!.waitForTimeout(600)
      const mcpDialog = page!.getByRole('dialog').last()
      await mcpDialog.getByRole('tab', { name: /custom/i }).click()
      await page!.waitForTimeout(500)
      await shot(page!, '04-mcp-custom-form')
      // Switch transport to stdio if not already, fill Name + Command.
      const stdioTab = mcpDialog.getByRole('tab', { name: /stdio/i }).first()
      if (await stdioTab.isVisible().catch(() => false)) {
        await stdioTab.click()
        await page!.waitForTimeout(300)
      }
      const nameInput = mcpDialog.locator('input[id$="-name"]').first()
      await expect(nameInput).toBeVisible({ timeout: 5000 })
      await nameInput.fill(MCP_NAME)
      const cmdInput = mcpDialog.locator('input[id$="-command"]').first()
      await expect(cmdInput).toBeVisible({ timeout: 5000 })
      await cmdInput.fill('/bin/echo')
      const saveBtn = mcpDialog
        .getByRole('button', { name: /^save configuration$|^add$|^save$|^add server$|^create$/i })
        .last()
      await expect(saveBtn).toBeEnabled({ timeout: 5000 })
      await saveBtn.click()
      await page!.waitForTimeout(1500)
      await expect(
        page!.getByRole('dialog').first().getByText(MCP_NAME, { exact: false }).first()
      ).toBeVisible({ timeout: 15000 })
      await shot(page!, '04-mcp-after-add')
      // Edit MCP_NAME -> MCP_EDITED_NAME.
      const mcpRow = page!
        .getByRole('dialog')
        .first()
        .locator('div')
        .filter({ hasText: MCP_NAME })
        .filter({ has: page!.locator('button[aria-label="Edit"]') })
        .last()
      await mcpRow.locator('button[aria-label="Edit"]').first().click()
      await page!.waitForTimeout(600)
      const editDialog = page!.getByRole('dialog').last()
      // Shared config section may be collapsed on edit (machineFirst=true).
      const editName = editDialog.locator('input[id$="-name"]').first()
      if (!(await editName.isVisible().catch(() => false))) {
        const sharedToggle = editDialog
          .getByRole('button', { name: /shared|configuration|connection/i })
          .first()
        if (await sharedToggle.isVisible().catch(() => false)) {
          await sharedToggle.click()
          await page!.waitForTimeout(400)
        }
      }
      await expect(editName).toBeVisible({ timeout: 5000 })
      await editName.fill(MCP_EDITED_NAME)
      const editSaveBtn = editDialog
        .getByRole('button', { name: /^save configuration$|^save$/i })
        .last()
      await expect(editSaveBtn).toBeEnabled({ timeout: 5000 })
      await editSaveBtn.click()
      await page!.waitForTimeout(1500)
      await expect(
        page!.getByRole('dialog').first().getByText(MCP_EDITED_NAME, { exact: false }).first()
      ).toBeVisible({ timeout: 15000 })
      await shot(page!, '04-mcp-after-edit')
      return { added: true, edited: true }
    })

    await runCheck('settings', 'agent_roles_add_and_edit', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/agent-roles`)
      await page!.waitForTimeout(1500)
      const addBtn = page!.getByRole('button', { name: /add role/i }).first()
      await expect(addBtn).toBeVisible({ timeout: 10000 })
      await addBtn.click()
      await page!.waitForTimeout(600)
      const roleDialog = page!.getByRole('dialog').last()
      const nameInput = roleDialog.getByPlaceholder('Name').first()
      await expect(nameInput).toBeVisible({ timeout: 5000 })
      await nameInput.fill(ROLE_NAME)
      // Select an available Agent config via combobox trigger (NOT the accordion header!).
      const agentSelect = roleDialog.getByRole('combobox').first()
      await expect(agentSelect).toBeVisible({ timeout: 5000 })
      await agentSelect.click()
      await page!.waitForTimeout(400)
      await shot(page!, '04-roles-agent-dropdown')
      const preferredOption = page!
        .getByRole('option', { name: new RegExp(`Scripted ACP|${AGENT_EDITED_NAME}`, 'i') })
        .first()
      const anyOption = page!.getByRole('option').first()
      const chosenOption = (await preferredOption.isVisible({ timeout: 3000 }).catch(() => false))
        ? preferredOption
        : anyOption
      await expect(chosenOption).toBeVisible({ timeout: 5000 })
      await chosenOption.click()
      await page!.waitForTimeout(400)
      await shot(page!, '04-roles-add-filled')
      const createBtn = roleDialog.getByRole('button', { name: /^create role$/i }).last()
      await expect(createBtn).toBeEnabled({ timeout: 5000 })
      await createBtn.click()
      await page!.waitForTimeout(1500)
      await expect(
        page!.getByRole('dialog').first().getByText(ROLE_NAME, { exact: false }).first()
      ).toBeVisible({ timeout: 15000 })
      await shot(page!, '04-roles-after-add')
      // Edit ROLE_NAME -> ROLE_EDITED_NAME.
      const roleRow = page!
        .getByRole('dialog')
        .first()
        .getByText(ROLE_NAME, { exact: false })
        .first()
      await roleRow.click()
      await page!.waitForTimeout(600)
      const editDialog = page!.getByRole('dialog').last()
      const editName = editDialog.getByPlaceholder('Name').first()
      await expect(editName).toBeVisible({ timeout: 5000 })
      await editName.fill(ROLE_EDITED_NAME)
      const saveBtn = editDialog.getByRole('button', { name: /^save$/i }).last()
      await expect(saveBtn).toBeEnabled({ timeout: 5000 })
      await saveBtn.click()
      await page!.waitForTimeout(1500)
      await expect(
        page!.getByRole('dialog').first().getByText(ROLE_EDITED_NAME, { exact: false }).first()
      ).toBeVisible({ timeout: 15000 })
      await shot(page!, '04-roles-after-edit')
      return { added: true, edited: true }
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
        .waitFor({ state: 'visible', timeout: 5000 })
        .then(() => true)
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
          await page!.keyboard.press('ControlOrMeta+Alt+b')
        }
        await page!.waitForTimeout(1200)
      }
      // First check the standalone Files directory tree tab via the panel launcher.
      let workspaceFilesTabVisible = false
      const launcherFilesBtn = page!.getByRole('button', { name: /^files$/i }).first()
      if (await launcherFilesBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await launcherFilesBtn.click()
        await page!.waitForTimeout(2000)
        workspaceFilesTabVisible = await page!
          .getByText('daily-untracked-note.md', { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 8000 })
          .then(() => true)
          .catch(() => false)
        await shot(page!, '05-workspace-files-tree')
        // Close the Files tab and reopen the right panel launcher if closing the last tab hid it.
        const closeFilesBtn = page!.locator('button[aria-label*="close" i]').last()
        if (await closeFilesBtn.isVisible().catch(() => false)) {
          await closeFilesBtn.click()
          await page!.waitForTimeout(500)
        }
        if (
          !(await page!
            .getByRole('button', { name: /all changes/i })
            .first()
            .isVisible()
            .catch(() => false))
        ) {
          await page!.keyboard.press('ControlOrMeta+Alt+b')
          await page!.waitForTimeout(800)
        }
      }
      // Click All Changes button inside the right side panel, inspect Files tree first, then click daily-tracked.ts for diff body!
      const allChangesBtn = page!.getByRole('button', { name: /all changes/i }).first()
      let changesVisible = false
      let diffVisible = false
      let diffInShadow = false
      let filesVisible = false
      let filesTrackedVisible = false
      if (await allChangesBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
        await allChangesBtn.click()
        await page!.waitForTimeout(2000)
        changesVisible = await page!
          .getByText('daily-tracked.ts', { exact: false })
          .last()
          .waitFor({ state: 'visible', timeout: 8000 })
          .then(() => true)
          .catch(() => false)
        await shot(page!, '05-changes-diff')
        // Check Files tree tab inside All Changes view BEFORE opening single-file diff pane.
        const filesTabBtn = page!.getByRole('button', { name: /^files$/i }).first()
        if (await filesTabBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
          await filesTabBtn.click()
          await page!.waitForTimeout(1500)
          filesVisible = await page!
            .getByText('daily-untracked-note.md', { exact: false })
            .first()
            .waitFor({ state: 'visible', timeout: 8000 })
            .then(() => true)
            .catch(() => false)
          filesTrackedVisible = await page!
            .getByText('daily-tracked.ts', { exact: false })
            .first()
            .waitFor({ state: 'visible', timeout: 5000 })
            .then(() => true)
            .catch(() => false)
          await shot(page!, '05-files-tree')
          const typesBtn = page!.getByRole('button', { name: /^types$/i }).first()
          if (await typesBtn.isVisible().catch(() => false)) {
            await typesBtn.click()
            await page!.waitForTimeout(800)
          }
        }
        const trackedFile = page!.getByText('daily-tracked.ts', { exact: false }).last()
        if (await trackedFile.isVisible({ timeout: 5000 }).catch(() => false)) {
          await trackedFile.click()
          const checkShadowForDiff = () =>
            page!.evaluate(() => {
              const seen = new Set<Node>()
              const walk = (root: Node): boolean => {
                if (seen.has(root)) return false
                seen.add(root)
                const el = root as HTMLElement
                if (el.textContent?.includes('after-daily-diff')) return true
                if (el.shadowRoot && walk(el.shadowRoot)) return true
                for (const child of Array.from(root.childNodes)) {
                  if (walk(child)) return true
                }
                return false
              }
              return walk(document.body)
            })
          const diffDeadline = Date.now() + 25000
          while (Date.now() < diffDeadline) {
            diffVisible = await page!
              .getByText('after-daily-diff', { exact: false })
              .first()
              .isVisible()
              .catch(() => false)
            if (diffVisible) break
            diffInShadow = await checkShadowForDiff().catch(() => false)
            if (diffInShadow) break
            await page!.waitForTimeout(500)
          }
          await shot(page!, '05-changes-diff-open')
        }
      }
      const panelText = await page!
        .evaluate(() => (document.body.innerText || '').replace(/\s+/g, ' ').trim().slice(-600))
        .catch(() => '')
      if (
        !changesVisible ||
        (!diffVisible && !diffInShadow) ||
        !filesVisible ||
        !workspaceFilesTabVisible
      ) {
        throw new Error(
          `Changes/diff/files check incomplete: changesVisible=${changesVisible} diffVisible=${diffVisible} diffInShadow=${diffInShadow} filesVisible=${filesVisible} workspaceFilesTabVisible=${workspaceFilesTabVisible}`
        )
      }
      return {
        mentionVisible,
        changesVisible,
        diffVisible,
        diffInShadow,
        filesVisible,
        filesTrackedVisible,
        workspaceFilesTabVisible,
        panelText
      }
    })

    // --- 5b. NEW SESSION WITH IMAGE + FILE ATTACHMENTS & NEW SESSION UNDER PROJECT ---
    let newAttSessionId = ''
    let newProjSessionId = ''
    await runCheck('new_session', 'with_image_and_file_attachments', async () => {
      await navigate(page!, `/${workspaceSlug}/chat`)
      await page!.waitForTimeout(800)
      const pngBytes = makeSolidPng(0x11, 0x77, 0xcc)
      const pngSha = sha256Hex(pngBytes)
      const pngPath = join(tmpRoot, 'daily-new-pixel.png')
      const txtBytes = Buffer.from(`synthetic daily new-session file ${NEW_ATT_MARKER}\n`, 'utf8')
      const txtSha = sha256Hex(txtBytes)
      const txtPath = join(tmpRoot, 'daily-new-note.txt')
      await writeFile(pngPath, pngBytes)
      await writeFile(txtPath, txtBytes)

      const fileInput = page!.locator('input[type="file"][multiple]').first()
      await fileInput.setInputFiles([pngPath, txtPath])
      const composer = page!.locator(COMPOSER_SELECTOR).first()
      await composer.fill(`[MARK:${NEW_ATT_MARKER}] [SCRIPTED:INSPECT_ATTACHMENTS]`)
      const sendBtn = page!.getByTestId('composer-send')
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect
        .poll(() => page!.evaluate(() => location.hash || location.pathname), { timeout: 30000 })
        .toMatch(/\/sessions\/[^/?#]+/)
      newAttSessionId = await page!.evaluate(() => {
        const m = (location.hash || location.pathname).match(/\/sessions\/([^/?#]+)/)
        return m?.[1] ?? ''
      })
      await expect
        .poll(() => readAcpPromptStarts(server.acpEventLogPath, NEW_ATT_MARKER), { timeout: 35000 })
        .toBe(1)
      await expect(
        page!
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${NEW_ATT_MARKER}]`, { exact: false })
          .or(
            page!
              .locator('[data-conversation-scroll-engine]')
              .getByText(pngSha.slice(0, 12), { exact: false })
          )
          .first()
      ).toBeVisible({ timeout: 35000 })
      await page!.waitForTimeout(1000)
      await shot(page!, '05b-new-session-attachments')
      const bodyText = await page!
        .locator('[data-conversation-scroll-engine]')
        .textContent()
        .catch(() => '')
      const acpCount = await readAcpPromptStarts(server.acpEventLogPath, NEW_ATT_MARKER)
      return {
        sessionId: newAttSessionId,
        acpCount,
        hasPngSha: bodyText?.includes(pngSha.slice(0, 12)) ?? false,
        hasTxtSha: bodyText?.includes(txtSha.slice(0, 12)) ?? false
      }
    })

    await runCheck('new_session', 'under_specific_project', async () => {
      await navigate(page!, `/${workspaceSlug}/chat`)
      await page!.waitForTimeout(800)
      const projectName = basename(server.projectDir)
      const pick = page!.getByRole('button', { name: /select a project/i }).first()
      if (await pick.isVisible({ timeout: 5000 }).catch(() => false)) {
        await pick.click()
        await page!.waitForTimeout(400)
        const searchInp = page!.getByPlaceholder(/search projects/i).first()
        if (await searchInp.isVisible({ timeout: 3000 }).catch(() => false)) {
          await searchInp.fill(projectName)
          await page!.waitForTimeout(400)
        }
        await page!.getByText(projectName, { exact: true }).first().click()
        await page!.waitForTimeout(500)
      }
      const composer = page!.locator(COMPOSER_SELECTOR).first()
      await composer.fill(`[MARK:${NEW_PROJ_MARKER}]`)
      const sendBtn = page!.getByTestId('composer-send')
      await expect(sendBtn).toBeEnabled({ timeout: 20000 })
      await sendBtn.click()
      await expect
        .poll(() => page!.evaluate(() => location.hash || location.pathname), { timeout: 30000 })
        .toMatch(/\/sessions\/[^/?#]+/)
      newProjSessionId = await page!.evaluate(() => {
        const m = (location.hash || location.pathname).match(/\/sessions\/([^/?#]+)/)
        return m?.[1] ?? ''
      })
      await expect
        .poll(() => readAcpPromptStarts(server.acpEventLogPath, NEW_PROJ_MARKER), {
          timeout: 35000
        })
        .toBe(1)
      await expect(
        page!
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${NEW_PROJ_MARKER}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 35000 })
      await shot(page!, '05b-new-session-project')
      const acpCount = await readAcpPromptStarts(server.acpEventLogPath, NEW_PROJ_MARKER)
      return { sessionId: newProjSessionId, projectName, acpCount }
    })

    // --- 6. ARCHIVE ---
    await runCheck('archive', 'open_and_verify', async () => {
      await navigate(page!, `/${workspaceSlug}/archive`)
      await page!.waitForTimeout(1500)
      await shot(page!, '06-archive')
      const hasSeededArchive = await page!
        .getByText('Daily Archived Seed', { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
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
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
      await shot(page!, '07-today-after-restart')
      return { persisted, text: await dumpVisibleText(page!, 400) }
    })

    await runCheck('schedules', 'persists_after_restart', async () => {
      await navigate(page!, `/${workspaceSlug}/schedules`)
      await page!.waitForTimeout(1500)
      const hasEdited = await page!
        .getByText(SCHEDULE_EDITED_TITLE, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      const hasProposed = await page!
        .getByText(PROPOSAL_TITLE, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      await shot(page!, '07-schedules-after-restart')
      if (!hasEdited || !hasProposed) {
        throw new Error(
          `Schedules restart persistence failed: hasEdited=${hasEdited} hasProposed=${hasProposed}`
        )
      }
      return { hasEdited, hasProposed, text: await dumpVisibleText(page!, 600) }
    })

    await runCheck('projects', 'persists_after_restart', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/projects`)
      await page!.waitForTimeout(1500)
      const persisted = await page!
        .getByRole('dialog')
        .first()
        .getByText('daily-extra-project', { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      await shot(page!, '07-projects-after-restart')
      if (!persisted) throw new Error('Added local project did not persist after restart')
      return { persisted }
    })

    await runCheck('settings', 'agents_edited_persists_and_delete', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/agents`)
      await page!.waitForTimeout(1500)
      const remoteTab = page!
        .getByRole('dialog')
        .first()
        .getByText(machineName, { exact: false })
        .first()
      if (await remoteTab.isVisible().catch(() => false)) {
        await remoteTab.click()
        await page!.waitForTimeout(800)
      }
      const editedVisible = await page!
        .getByRole('dialog')
        .first()
        .getByText(AGENT_EDITED_NAME, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!editedVisible) throw new Error(`Edited agent ${AGENT_EDITED_NAME} missing after restart`)
      // Delete it via the row's "..." menu -> Delete -> confirm.
      const agentRow = page!
        .getByRole('dialog')
        .first()
        .locator('div')
        .filter({ hasText: AGENT_EDITED_NAME })
        .filter({ has: page!.locator('button[aria-haspopup="menu"]') })
        .last()
      await agentRow.locator('button[aria-haspopup="menu"]').first().click()
      await page!.waitForTimeout(400)
      const delItem = page!.getByRole('menuitem', { name: /delete|remove/i }).first()
      await expect(delItem).toBeVisible({ timeout: 5000 })
      await delItem.click()
      await page!.waitForTimeout(500)
      const confirmDel = page!
        .getByRole('alertdialog')
        .or(page!.getByRole('dialog').last())
        .getByRole('button', { name: /^delete$|^remove$/i })
        .last()
      if (await confirmDel.isVisible({ timeout: 4000 }).catch(() => false)) {
        await confirmDel.click()
        await page!.waitForTimeout(1200)
      }
      await shot(page!, '07-agents-after-delete')
      return { editedVisible, deleted: true }
    })

    await runCheck('settings', 'mcp_edited_persists_and_delete', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/mcp`)
      await page!.waitForTimeout(1500)
      const editedVisible = await page!
        .getByRole('dialog')
        .first()
        .getByText(MCP_EDITED_NAME, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!editedVisible) throw new Error(`Edited MCP ${MCP_EDITED_NAME} missing after restart`)
      const mcpRow = page!
        .getByRole('dialog')
        .first()
        .locator('div')
        .filter({ hasText: MCP_EDITED_NAME })
        .filter({ has: page!.locator('button[aria-label="Remove"]') })
        .last()
      await mcpRow.locator('button[aria-label="Remove"]').first().click()
      await page!.waitForTimeout(500)
      const confirmDel = page!
        .getByRole('alertdialog')
        .getByRole('button', { name: /^remove$|^delete$/i })
        .last()
      await expect(confirmDel).toBeVisible({ timeout: 5000 })
      await confirmDel.click()
      await page!.waitForTimeout(1200)
      await shot(page!, '07-mcp-after-delete')
      return { editedVisible, deleted: true }
    })

    await runCheck('settings', 'roles_edited_persists_and_delete', async () => {
      await navigate(page!, `/${workspaceSlug}/settings/agent-roles`)
      await page!.waitForTimeout(1500)
      const editedVisible = await page!
        .getByRole('dialog')
        .first()
        .getByText(ROLE_EDITED_NAME, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (!editedVisible) throw new Error(`Edited role ${ROLE_EDITED_NAME} missing after restart`)
      const roleRow = page!
        .getByRole('dialog')
        .first()
        .locator('div')
        .filter({ hasText: ROLE_EDITED_NAME })
        .filter({ has: page!.locator('button[aria-label="Remove"]') })
        .last()
      await roleRow.locator('button[aria-label="Remove"]').first().click()
      await page!.waitForTimeout(500)
      const confirmDel = page!
        .getByRole('alertdialog')
        .getByRole('button', { name: /^remove$|^delete$/i })
        .last()
      await expect(confirmDel).toBeVisible({ timeout: 5000 })
      await confirmDel.click()
      await page!.waitForTimeout(1200)
      await shot(page!, '07-roles-after-delete')
      return { editedVisible, deleted: true }
    })

    await closeSettingsModal()

    await runCheck('schedules', 'delete_from_detail', async () => {
      await navigate(page!, `/${workspaceSlug}/schedules`)
      await page!.waitForTimeout(1500)
      await page!.getByText(SCHEDULE_EDITED_TITLE, { exact: false }).first().click()
      await page!.waitForTimeout(800)
      const detailDialog = page!.getByRole('dialog').last()
      const moreBtn = detailDialog
        .locator(
          'button[aria-label*="more" i], button[aria-label*="action" i], button[aria-haspopup="menu"]'
        )
        .first()
      await expect(moreBtn).toBeVisible({ timeout: 5000 })
      await moreBtn.click()
      await page!.waitForTimeout(400)
      const delItem = page!.getByRole('menuitem', { name: /delete/i }).first()
      await expect(delItem).toBeVisible({ timeout: 5000 })
      await delItem.click()
      await page!.waitForTimeout(400)
      const confirmDel = page!
        .getByRole('alertdialog')
        .getByRole('button', { name: /^delete$/i })
        .last()
      await expect(confirmDel).toBeVisible({ timeout: 5000 })
      await confirmDel.click()
      await page!.waitForTimeout(1500)
      await shot(page!, '07-schedules-after-delete')
      return { deleted: true }
    })

    await runCheck('new_session', 'persists_after_restart', async () => {
      let attPersisted = false
      if (newAttSessionId) {
        await navigate(page!, `/${workspaceSlug}/sessions/${newAttSessionId}`)
        attPersisted = await page!
          .locator('[data-conversation-scroll-engine]')
          .getByText(NEW_ATT_MARKER, { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 20000 })
          .then(() => true)
          .catch(() => false)
      }
      let projPersisted = false
      if (newProjSessionId) {
        await navigate(page!, `/${workspaceSlug}/sessions/${newProjSessionId}`)
        projPersisted = await page!
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${NEW_PROJ_MARKER}]`, { exact: false })
          .first()
          .waitFor({ state: 'visible', timeout: 20000 })
          .then(() => true)
          .catch(() => false)
      }
      const attAcpCount = await readAcpPromptStarts(server.acpEventLogPath, NEW_ATT_MARKER)
      const projAcpCount = await readAcpPromptStarts(server.acpEventLogPath, NEW_PROJ_MARKER)
      if (!attPersisted || !projPersisted || attAcpCount !== 1 || projAcpCount !== 1) {
        throw new Error(
          `New session check failed: attPersisted=${attPersisted} projPersisted=${projPersisted} attAcpCount=${attAcpCount} projAcpCount=${projAcpCount}`
        )
      }
      return { attPersisted, projPersisted, attAcpCount, projAcpCount }
    })

    await runCheck('archive', 'persists_after_restart', async () => {
      await navigate(page!, `/${workspaceSlug}/archive`)
      await page!.waitForTimeout(1500)
      const hasSeededArchive = await page!
        .getByText('Daily Archived Seed', { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      return { hasSeededArchive }
    })

    // --- 8. RESTART #2: VERIFY DELETIONS PERSIST ---
    await closeDesktopApp(app)
    app = undefined
    page = undefined

    const relaunched2 = await launchDesktop({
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
    app = relaunched2.app
    page = relaunched2.page

    await runCheck('deletes', 'persist_after_second_restart', async () => {
      await navigate(page!, `/${workspaceSlug}/schedules`)
      await page!.waitForTimeout(1500)
      const scheduleGone = !(await page!
        .getByText(SCHEDULE_EDITED_TITLE, { exact: false })
        .first()
        .isVisible({ timeout: 3000 })
        .catch(() => false))

      await navigate(page!, `/${workspaceSlug}/settings/agents`)
      await page!.waitForTimeout(1200)
      const remoteTab = page!
        .getByRole('dialog')
        .first()
        .getByText(machineName, { exact: false })
        .first()
      if (await remoteTab.isVisible().catch(() => false)) {
        await remoteTab.click()
        await page!.waitForTimeout(600)
      }
      const agentGone = !(await page!
        .getByRole('dialog')
        .first()
        .getByText(AGENT_EDITED_NAME, { exact: false })
        .first()
        .isVisible({ timeout: 3000 })
        .catch(() => false))

      await navigate(page!, `/${workspaceSlug}/settings/mcp`)
      await page!.waitForTimeout(1200)
      const mcpGone = !(await page!
        .getByRole('dialog')
        .first()
        .getByText(MCP_EDITED_NAME, { exact: false })
        .first()
        .isVisible({ timeout: 3000 })
        .catch(() => false))

      await navigate(page!, `/${workspaceSlug}/settings/agent-roles`)
      await page!.waitForTimeout(1200)
      const roleGone = !(await page!
        .getByRole('dialog')
        .first()
        .getByText(ROLE_EDITED_NAME, { exact: false })
        .first()
        .isVisible({ timeout: 3000 })
        .catch(() => false))

      await shot(page!, '08-deletes-verified')
      if (!scheduleGone || !agentGone || !mcpGone || !roleGone) {
        throw new Error(
          `Deletions did not persist across restart: scheduleGone=${scheduleGone} agentGone=${agentGone} mcpGone=${mcpGone} roleGone=${roleGone}`
        )
      }
      return { scheduleGone, agentGone, mcpGone, roleGone }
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
    const failedChecks = results.filter((r) => r.status === 'fail')
    expect(failedChecks, `Failed daily checks: ${JSON.stringify(failedChecks)}`).toEqual([])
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
