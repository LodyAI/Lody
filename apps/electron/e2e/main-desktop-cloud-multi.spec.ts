import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  test,
  expect,
  _electron,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import { DEFAULT_RUST_LOG_FILTER } from './lib/cloud-fixture.mts'
import {
  buildMergedTimeline,
  collectEnvironmentInfo,
  formatRerunCommand,
  readGitInfo,
  renderDiagnosisMarkdown
} from './lib/diagnostics.mts'
import { selectProject as selectProjectShared } from './lib/host-endpoint.mts'
import { redactText, redactValue } from './lib/redact.mts'
import { caseSlug, createSeededRng, deriveCaseSeed, resolveRoundSeed } from './lib/rng.mts'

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
const RUST_LOG_FILTER = process.env.RUST_LOG?.trim() || DEFAULT_RUST_LOG_FILTER

const caseRngCache = new Map<string, ReturnType<typeof createSeededRng>>()

function currentCaseRng() {
  const info = test.info()
  const key = `${info.testId}:${info.repeatEachIndex}`
  let rng = caseRngCache.get(key)
  if (!rng) {
    rng = createSeededRng(deriveCaseSeed(resolveRoundSeed(), info.title))
    caseRngCache.set(key, rng)
  }
  return rng
}

type SessionFormat = 'roost' | 'loro'

test.setTimeout(240000)

interface TraceRecord {
  target?: unknown
  message?: unknown
  method?: unknown
  workspace_id?: unknown
  session_id?: unknown
  fields?: Record<string, unknown>
}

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

function parseTraceRecords(lines: string[]): TraceRecord[] {
  const out: TraceRecord[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as TraceRecord
      if (parsed && typeof parsed === 'object') out.push(parsed)
    } catch {
      // Ignore partial lines.
    }
  }
  return out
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
  readonly acpEventLogPath: string
  readonly projectDir: string
  close(): Promise<void>
}

async function startSharedSelfhost(opts: { startDaemon?: boolean } = {}): Promise<SelfhostContext> {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: opts.startDaemon ?? false,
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
  invokeOn<T = unknown>(page: Page, channel: string, ...args: unknown[]): Promise<T>
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  bridgeOn<T = unknown>(page: Page, method: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(page: Page, options?: { roost?: boolean; behavior?: 'queue' | 'guide' }): Promise<void>
  signInAndOpenWorkspace(options?: {
    roost?: boolean
    workspaceId?: string
    workspaceSlug?: string
  }): Promise<Page>
  configureLocalAgent(options?: { acpEventLogPath?: string }): Promise<{ projectName: string }>
  saveFailureArtifacts(prefix: string, error?: unknown): Promise<void>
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
      // On Unix, omit LODY_E2E_LOCAL_CLI_HOST_PORT to use a per-dataDir Unix socket (no port race).
      const hostEndpointEnv: Record<string, string> =
        process.platform === 'win32'
          ? {
              LODY_E2E_LOCAL_CLI_HOST_PIPE: String.raw`\\.\pipe\lody-e2e-${box.runId}-${Date.now()}`
            }
          : {}
      const env = box.env({
        ...hostEndpointEnv,
        HOME: homeDir,
        XDG_STATE_HOME: xdgStateDir,
        LODY_PLATFORM: 'cloud',
        LODY_DESKTOP_APP_SERVER: '1',
        LODY_CLI_RUNTIME: 'rust-strict',
        LODY_E2E: '1',
        ...(process.env.LODY_E2E_SHOW_WINDOW === '1' ? { LODY_E2E_SHOW_WINDOW: '1' } : {}),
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
      const targetWsId = options.workspaceId ?? ctx.workspaceId
      const targetWsSlug = options.workspaceSlug ?? ctx.workspaceSlug
      const page = await client.launch()
      const login = await client.invoke<{ data?: { user?: { id?: string } } }>(
        'auth.signInWithDevEmailPassword',
        { email: ctx.email, password: ctx.password, rememberMe: true }
      )
      expect(login.data?.user?.id).toBe(ctx.userId)
      await client.invoke('auth.setActive', { organizationId: targetWsId })
      await client.presetPage(page, { roost: options.roost ?? true, behavior: 'queue' })
      await waitForRuntimeReady(page)
      await client.bridge('navigate', `/${targetWsSlug}/chat`)
      await expect
        .poll(() => client.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId: targetWsId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async configureLocalAgent(options = {}) {
      const page = client.page!
      await expect.poll(() => client.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
      const project = await client.bridge<{ name: string }>('addLocalProject', ctx.projectDir)
      await client.bridge('seedCustomAgent', {
        name: 'Desktop Scripted ACP',
        command: scriptedAcpBin,
        args: ['--event-log', options.acpEventLogPath ?? ctx.acpEventLogPath]
      })
      await selectProject(page, project.name)
      return { projectName: project.name }
    },
    async saveFailureArtifacts(prefix: string, error?: unknown) {
      const info = test.info()
      const roundSeed = resolveRoundSeed()
      const caseName = info.title
      const repeatLabel = process.env.LODY_ACCEPTANCE_REPEAT_INDEX?.trim() || '1'
      const archiveDir = process.env.LODY_ACCEPTANCE_ROUND_DIR?.trim()
        ? join(
            process.env.LODY_ACCEPTANCE_ROUND_DIR.trim(),
            `${caseSlug(caseName)}-r${repeatLabel}`
          )
        : info.outputDir
      await mkdir(archiveDir, { recursive: true })
      const resolvedErr = error ?? info.error
      const failureError =
        resolvedErr instanceof Error
          ? resolvedErr.stack || resolvedErr.message
          : resolvedErr && typeof resolvedErr === 'object' && 'message' in resolvedErr
            ? String(
                (resolvedErr as { stack?: unknown; message?: unknown }).stack ??
                  (resolvedErr as { message?: unknown }).message
              )
            : resolvedErr !== undefined && resolvedErr !== null
              ? String(resolvedErr)
              : null

      for (const [index, win] of (client.app?.windows() ?? []).entries()) {
        const shotPath = info.outputPath(`${prefix}-${label}-${index}.png`)
        await win
          .screenshot({ path: shotPath, timeout: 5000 })
          .then(async () => {
            await info.attach(`${prefix}-${label}-${index}.png`, {
              path: shotPath,
              contentType: 'image/png'
            })
            if (archiveDir !== info.outputDir) {
              await cp(shotPath, join(archiveDir, `${prefix}-${label}-${index}.png`)).catch(
                () => undefined
              )
            }
          })
          .catch(() => undefined)
      }
      if (existsSync(join(dataDir, 'logs'))) {
        await cp(join(dataDir, 'logs'), info.outputPath(`logs-${label}`), {
          recursive: true
        }).catch(() => undefined)
        if (archiveDir !== info.outputDir) {
          await cp(join(dataDir, 'logs'), join(archiveDir, `logs-${label}`), {
            recursive: true
          }).catch(() => undefined)
        }
      }
      if (existsSync(consoleLogPath)) {
        const raw = await readFile(consoleLogPath, 'utf8').catch(() => '')
        const redacted = redactText(raw)
        await writeFile(info.outputPath(`console-${label}.log`), redacted, 'utf8').catch(
          () => undefined
        )
        if (archiveDir !== info.outputDir) {
          await writeFile(join(archiveDir, `console-${label}.log`), redacted, 'utf8').catch(
            () => undefined
          )
        }
      }
      if (ctx.server.dataDir && existsSync(join(ctx.server.dataDir, 'logs'))) {
        await cp(join(ctx.server.dataDir, 'logs'), info.outputPath(`remote-daemon-logs-${label}`), {
          recursive: true
        }).catch(() => undefined)
        if (archiveDir !== info.outputDir) {
          await cp(
            join(ctx.server.dataDir, 'logs'),
            join(archiveDir, `remote-daemon-logs-${label}`),
            {
              recursive: true
            }
          ).catch(() => undefined)
        }
      }
      let acpRaw: Record<string, unknown>[] = []
      if (ctx.acpEventLogPath && existsSync(ctx.acpEventLogPath)) {
        const raw = await readFile(ctx.acpEventLogPath, 'utf8').catch(() => '')
        if (archiveDir !== info.outputDir) {
          await writeFile(join(archiveDir, 'acp-events.jsonl'), redactText(raw), 'utf8').catch(
            () => undefined
          )
        }
        acpRaw = raw
          .split('\n')
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return [JSON.parse(line) as Record<string, unknown>]
            } catch {
              return []
            }
          })
      }
      const git = readGitInfo(repoRoot)
      const rerunCommand = formatRerunCommand({
        seed: roundSeed,
        backend: 'mock',
        spec: 'main-desktop-cloud-multi.spec.ts',
        grep: caseName,
        appServerBin,
        rustCliBin,
        scriptedAcpBin,
        electronDir,
        commit: git.commit
      })
      const envInfo = collectEnvironmentInfo({
        roundSeed,
        caseSeed: deriveCaseSeed(roundSeed, caseName),
        caseName,
        label,
        git,
        rerunCommand
      })
      await writeFile(
        info.outputPath(`environment-${label}.json`),
        `${JSON.stringify(envInfo, null, 2)}\n`,
        'utf8'
      ).catch(() => undefined)
      const readLines = async (dir: string) => {
        if (!existsSync(dir)) return []
        const files = (await readdir(dir)).filter((n) => /^daemon-.*\.jsonl$/.test(n)).sort()
        const contents = await Promise.all(
          files.map((n) => readFile(join(dir, n), 'utf8').catch(() => ''))
        )
        return contents.join('\n').split('\n').filter(Boolean)
      }
      const daemonLines = await readLines(join(dataDir, 'logs'))
      const remoteDaemonLines = ctx.server.dataDir
        ? await readLines(join(ctx.server.dataDir, 'logs'))
        : []
      const { events, diagnosis } = buildMergedTimeline({
        daemonLines,
        remoteDaemonLines,
        acpEvents: acpRaw,
        failureError
      })
      await writeFile(join(archiveDir, 'repro.txt'), `${rerunCommand}\n`, 'utf8').catch(
        () => undefined
      )
      await writeFile(
        join(archiveDir, 'environment.json'),
        `${JSON.stringify(envInfo, null, 2)}\n`,
        'utf8'
      ).catch(() => undefined)
      await writeFile(
        join(archiveDir, 'timeline.jsonl'),
        `${events.map((e) => JSON.stringify(redactValue(e))).join('\n')}${events.length ? '\n' : ''}`,
        'utf8'
      ).catch(() => undefined)
      await writeFile(
        join(archiveDir, 'diagnosis.json'),
        `${JSON.stringify(redactValue(diagnosis), null, 2)}\n`,
        'utf8'
      ).catch(() => undefined)
      await writeFile(
        join(archiveDir, 'diagnosis.md'),
        redactText(renderDiagnosisMarkdown(diagnosis, rerunCommand)),
        'utf8'
      ).catch(() => undefined)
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
        console.log(`[main-desktop-cloud-multi:${label}] preserved temp root:`, tmpRoot)
      } else {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
  return client
}

async function selectProject(page: Page, projectName: string): Promise<void> {
  await selectProjectShared(page, projectName)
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
    timeout: 30000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
}

async function createSessionOfFormat(
  client: DesktopClient,
  ctx: SelfhostContext,
  format: SessionFormat,
  projectName: string,
  label: string
): Promise<{ sessionId: string; seedToken: string }> {
  const page = client.page!
  await client.presetPage(page, { roost: format === 'roost', behavior: 'queue' })
  await waitForRuntimeReady(page)
  await client.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
  await expect
    .poll(() => client.bridge('getState'), { timeout: 45000 })
    .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
  await selectProject(page, projectName)

  const composer = page.locator(COMPOSER_SELECTOR).first()
  const sendButton = page.getByTestId('composer-send')
  const seedToken = `${format}-${label}-${currentCaseRng().uuid().slice(0, 8)}`
  await composer.fill(`[MARK:${seedToken}]`)
  await expect(sendButton).toBeEnabled({ timeout: 15000 })
  await sendButton.click()

  await expect
    .poll(() => routePath(page), { timeout: 30000 })
    .toMatch(new RegExp(`^/${ctx.workspaceSlug}/sessions/[^/]+$`, 'u'))
  const sessionId = routePath(page).split('/').at(-1)!
  await expect(
    page
      .locator('[data-conversation-scroll-engine]')
      .getByText(`Echo: [MARK:${seedToken}]`, { exact: false })
      .first()
  ).toBeVisible({ timeout: 30000 })
  return { sessionId, seedToken }
}

// =========================================================================
// 3. Multi-window inside ONE Desktop (same session + different sessions)
// =========================================================================
for (const format of ['roost', 'loro'] as const) {
  test(`multi-window (${format}): live updates, cross-window stop, and independent drafts`, async () => {
    const ctx = await startSharedSelfhost()
    const d = await createDesktopClient(ctx, `win-${format}`)
    let failed = false
    try {
      const page1 = await d.signInAndOpenWorkspace({ roost: format === 'roost' })
      const { projectName } = await d.configureLocalAgent()
      const { sessionId: sessionA } = await createSessionOfFormat(
        d,
        ctx,
        format,
        projectName,
        'mwA'
      )
      const { sessionId: sessionB } = await createSessionOfFormat(
        d,
        ctx,
        format,
        projectName,
        'mwB'
      )

      // Switch back to Roost-on mode (normal Lody Next) if testing legacy loro coexistence.
      if (format === 'loro') {
        await d.presetPage(page1, { roost: true, behavior: 'queue' })
        await waitForRuntimeReady(page1)
      }
      await navigateToSession(page1, d, ctx.workspaceSlug, sessionA)

      // Open a second Electron window on the SAME session A.
      const windowPromise = d.app!.waitForEvent('window', { timeout: 30000 })
      await d.invoke('app.openWindow', { workspace: ctx.workspaceSlug, sessionId: sessionA })
      const page2 = await windowPromise
      page2.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await waitForRuntimeReady(page2)
      await expect(page2).toHaveURL(
        new RegExp(`#/${ctx.workspaceSlug}/sessions/${sessionA}`, 'u'),
        {
          timeout: 30000
        }
      )
      await expect(page2.locator(`[data-window-session-stream-ready="${sessionA}"]`)).toBeVisible({
        timeout: 30000
      })

      // Live update: send from window 1 -> window 2 sees the reply without reloading.
      const syncToken = `mw-sync-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await page1.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${syncToken}]`)
      await page1.getByTestId('composer-send').click()
      await expect(
        page1
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${syncToken}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 30000 })
      await expect(
        page2
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${syncToken}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 30000 })

      // Cross-window Stop: start held turn in window 1, stop from window 2.
      const holdBarrier = join(d.tmpRoot, `mw-hold-${format}-${currentCaseRng().uuid()}`)
      const holdToken = `mw-hold-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await page1
        .locator(COMPOSER_SELECTOR)
        .first()
        .fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
      await page1.getByTestId('composer-send').click()
      await expect
        .poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 })
        .toBe(true)
      const stopBtn2 = page2.getByTestId('composer-stop')
      await expect(stopBtn2).toBeVisible({ timeout: 20000 })
      await stopBtn2.click()
      await expect
        .poll(
          async () =>
            (await readAcpEvents(ctx.acpEventLogPath)).some(
              (ev) => ev.event === 'prompt-end' && ev.stop_reason === 'cancelled'
            ),
          { timeout: 25000 }
        )
        .toBe(true)
      await expect(page1.getByTestId('composer-stop')).toBeHidden({ timeout: 20000 })

      // Independent drafts across different sessions (window 1 on A, window 2 on B).
      await navigateToSession(page2, d, ctx.workspaceSlug, sessionB)
      const draftA = `draft-win1-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      const draftB = `draft-win2-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await page1.locator(COMPOSER_SELECTOR).first().fill(draftA)
      await page2.locator(COMPOSER_SELECTOR).first().fill(draftB)
      await page1.waitForTimeout(600)
      expect(await readComposerText(page1)).toContain(draftA)
      expect(await readComposerText(page1)).not.toContain(draftB)
      expect(await readComposerText(page2)).toContain(draftB)
      expect(await readComposerText(page2)).not.toContain(draftA)

      await page2.close()
      expect(d.pageErrors).toEqual([])
      expect(d.reactErrors).toEqual([])
    } catch (error) {
      failed = true
      await d.saveFailureArtifacts(`failure-multi-window-${format}`, error)
      throw error
    } finally {
      await d.dispose(failed)
      await ctx.close()
    }
  })
}

// =========================================================================
// 4. Switch workspace + sign-out / sign-in (roost & loro)
// =========================================================================
test('workspace switch & sign-out/sign-in: no data leak, releases old views, restores both roost and loro', async () => {
  const ctx = await startSharedSelfhost()
  const d = await createDesktopClient(ctx, 'ws-switch')
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: true })
    const { projectName } = await d.configureLocalAgent()

    // Create both Roost and legacy Loro sessions in Workspace 1.
    const { sessionId: roostWs1, seedToken: roostWs1Token } = await createSessionOfFormat(
      d,
      ctx,
      'roost',
      projectName,
      'ws1'
    )
    const { sessionId: loroWs1, seedToken: loroWs1Token } = await createSessionOfFormat(
      d,
      ctx,
      'loro',
      projectName,
      'ws1'
    )
    await d.presetPage(page, { roost: true, behavior: 'queue' })
    await waitForRuntimeReady(page)

    // Rename WS1 sessions so sidebar checks are unambiguous.
    const ws1RoostTitle = `WS1 Roost ${currentCaseRng().uuid().slice(0, 6)}`
    await d.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
    await expect(page.locator(`[data-sidebar-session-id="${roostWs1}"]`)).toBeVisible({
      timeout: 20000
    })
    await page.locator(`[data-sidebar-session-id="${roostWs1}"]`).first().click({ button: 'right' })
    await page
      .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
      .first()
      .click()
    await page.getByRole('dialog').last().locator('textarea, input').first().fill(ws1RoostTitle)
    await page
      .getByRole('dialog')
      .last()
      .getByRole('button', { name: /^(Save|保存)$/u })
      .first()
      .click()
    await expect(
      page.locator(`[data-sidebar-session-id="${roostWs1}"]`).getByText(ws1RoostTitle)
    ).toBeVisible({
      timeout: 15000
    })

    // Create a second plaintext workspace through the UI flow so refetchOrganizationState() stays in sync.
    const ws2Slug = `ws-second-${currentCaseRng().uuid().slice(0, 6)}`
    const ws2Name = 'Second Workspace'
    const traceBeforeSwitch = (await readDaemonTrace(d.dataDir)).length

    await d.bridge('navigate', '/workspace/create?allowExisting=true')
    await expect(page.getByTestId('create-workspace-page')).toBeVisible({ timeout: 20000 })
    await page.locator('#workspace-name').fill(ws2Name)
    await page.locator('#workspace-slug').fill(ws2Slug)
    const createWsBtn = page.getByRole('button', { name: /Create workspace/i }).first()
    await expect(createWsBtn).toBeEnabled({ timeout: 15000 })
    await createWsBtn.click()

    await expect
      .poll(
        async () => {
          const state = (await d.bridge('getState')) as {
            workspaceId?: string
            runtimeReady?: boolean
          }
          return (
            state.runtimeReady === true &&
            Boolean(state.workspaceId) &&
            state.workspaceId !== ctx.workspaceId
          )
        },
        { timeout: 45000 }
      )
      .toBe(true)
    const ws2Id = ((await d.bridge('getState')) as { workspaceId: string }).workspaceId
    expect(typeof ws2Id).toBe('string')
    expect(ws2Id).not.toBe(ctx.workspaceId)

    // WS1 sessions must NOT leak into WS2 sidebar.
    await expect(page.locator(`[data-sidebar-session-id="${roostWs1}"]`)).toHaveCount(0, {
      timeout: 15000
    })
    await expect(page.locator(`[data-sidebar-session-id="${loroWs1}"]`)).toHaveCount(0, {
      timeout: 15000
    })
    await expect(page.getByText(ws1RoostTitle)).toHaveCount(0)

    // Verify daemon released WS1 views/watches on switch.
    await expect
      .poll(
        async () => {
          const newLines = (await readDaemonTrace(d.dataDir)).slice(traceBeforeSwitch)
          const recs = parseTraceRecords(newLines)
          const detached = recs.some(
            (r) =>
              r.message === 'rpc completed' &&
              (r.method === 'workspace/detach' || r.method === 'watch/close')
          )
          return detached
        },
        { timeout: 15000 }
      )
      .toBe(true)

    // Switch back to Workspace 1 -> both Roost and Loro sessions still work.
    await d.invoke('auth.setActive', { organizationId: ctx.workspaceId })
    await d.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })
    await expect(
      page.locator(`[data-sidebar-session-id="${roostWs1}"]`).getByText(ws1RoostTitle)
    ).toBeVisible({
      timeout: 25000
    })
    await expect(page.locator(`[data-sidebar-session-id="${loroWs1}"]`)).toBeVisible({
      timeout: 25000
    })

    // Sign out -> verify unauthenticated state -> sign back in -> verify WS1 intact & usable.
    await d.invoke('auth.signOut')
    await expect
      .poll(() => d.invoke<{ phase?: string }>('auth.getLoginState'), { timeout: 20000 })
      .toMatchObject({ phase: expect.not.stringMatching(/^authenticated$/) })

    const relogin = await d.invoke<{ data?: { user?: { id?: string } } }>(
      'auth.signInWithDevEmailPassword',
      { email: ctx.email, password: ctx.password, rememberMe: true }
    )
    expect(relogin.data?.user?.id).toBe(ctx.userId)
    await d.invoke('auth.setActive', { organizationId: ctx.workspaceId })
    await d.presetPage(page, { roost: true, behavior: 'queue' })
    await waitForRuntimeReady(page)
    await d.bridge('navigate', `/${ctx.workspaceSlug}/chat`)
    await expect
      .poll(() => d.bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId: ctx.workspaceId, runtimeReady: true })

    // Verify Roost history + follow-up send after re-login.
    await navigateToSession(page, d, ctx.workspaceSlug, roostWs1)
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText(roostWs1Token, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })
    const roostAfter = `roost-relogin-${currentCaseRng().uuid().slice(0, 8)}`
    await page.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${roostAfter}]`)
    await page.getByTestId('composer-send').click()
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostAfter}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    // Verify legacy Loro history + follow-up send after re-login.
    await navigateToSession(page, d, ctx.workspaceSlug, loroWs1)
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText(loroWs1Token, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })
    const loroAfter = `loro-relogin-${currentCaseRng().uuid().slice(0, 8)}`
    await page.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${loroAfter}]`)
    await page.getByTestId('composer-send').click()
    await expect(
      page
        .locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${loroAfter}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 30000 })

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-workspace-switch-relogin', error)
    throw error
  } finally {
    await d.dispose(failed)
    await ctx.close()
  }
})

// =========================================================================
// 2. Two Desktop instances, same account & workspace (roost & loro)
// =========================================================================
for (const format of ['roost', 'loro'] as const) {
  test(`two desktops (${format}): live sync for send/rename/pin/archive and concurrent send/stop`, async () => {
    const ctx = await startSharedSelfhost()
    const a = await createDesktopClient(ctx, `deskA-${format}`)
    const b = await createDesktopClient(ctx, `deskB-${format}`)
    let failed = false
    try {
      const pageA = await a.signInAndOpenWorkspace({ roost: format === 'roost' })
      const { projectName } = await a.configureLocalAgent()
      const { sessionId } = await createSessionOfFormat(a, ctx, format, projectName, 'dualA')
      if (format === 'loro') {
        await a.presetPage(pageA, { roost: true, behavior: 'queue' })
        await waitForRuntimeReady(pageA)
      }
      await navigateToSession(pageA, a, ctx.workspaceSlug, sessionId)

      // Launch Desktop B with completely separate dataDir/profileDir on the SAME account & workspace.
      const pageB = await b.signInAndOpenWorkspace({ roost: true })
      const rowA = () => pageA.locator(`[data-sidebar-session-id="${sessionId}"]`).first()
      const rowB = () => pageB.locator(`[data-sidebar-session-id="${sessionId}"]`).first()

      // B sees the session created by A.
      await expect(rowB()).toBeVisible({ timeout: 30000 })
      await navigateToSession(pageB, b, ctx.workspaceSlug, sessionId)

      // A sends -> B sees reply live.
      const liveToken = `dual-live-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await pageA.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${liveToken}]`)
      await pageA.getByTestId('composer-send').click()
      await expect(
        pageB
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${liveToken}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 30000 })

      // A renames -> B sees renamed title live.
      const renamed = `Dual ${format} ${currentCaseRng().uuid().slice(0, 6)}`
      await rowA().click({ button: 'right' })
      await pageA
        .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
        .first()
        .click()
      await pageA.getByRole('dialog').last().locator('textarea, input').first().fill(renamed)
      await pageA
        .getByRole('dialog')
        .last()
        .getByRole('button', { name: /^(Save|保存)$/u })
        .first()
        .click()
      await expect(rowB().getByText(renamed)).toBeVisible({ timeout: 25000 })

      // A pins -> B sees Unpin Session in context menu.
      await rowA().click({ button: 'right' })
      await pageA
        .getByRole('menuitem', { name: /^(Pin Session|置顶会话)$/u })
        .first()
        .click()
      await expect
        .poll(
          async () => {
            await rowB().click({ button: 'right' })
            const visible = await pageB
              .getByRole('menuitem', { name: /^(Unpin Session|取消置顶)$/u })
              .first()
              .isVisible()
              .catch(() => false)
            await pageB.keyboard.press('Escape')
            return visible
          },
          { timeout: 25000, intervals: [500, 1000] }
        )
        .toBe(true)

      // A archives -> B sees it disappear from active sidebar; restore -> B sees it back.
      await rowA().click({ button: 'right' })
      await pageA
        .getByRole('menuitem', { name: /^(Archive Session|归档会话)$/u })
        .first()
        .click()
      const confirmArchive = pageA
        .getByRole('dialog')
        .getByRole('button', { name: /^(Archive|归档)$/u })
        .first()
      if (await confirmArchive.isVisible({ timeout: 2000 }).catch(() => false)) {
        await confirmArchive.click()
      }
      await expect(rowB()).toHaveCount(0, { timeout: 25000 })

      await a.bridge('navigate', `/${ctx.workspaceSlug}/archive`)
      await expect(pageA.getByText(renamed).first()).toBeVisible({ timeout: 25000 })
      const archiveRow = pageA
        .locator('li, tr, [role="listitem"], [data-archive-row], div')
        .filter({ hasText: renamed })
        .filter({ has: pageA.getByRole('button', { name: /^(Restore session|Restore|恢复)$/u }) })
        .last()
      await archiveRow
        .getByRole('button', { name: /^(Restore session|Restore|恢复)$/u })
        .first()
        .click()
      await expect(rowB().getByText(renamed)).toBeVisible({ timeout: 25000 })

      // Near-simultaneous sends from A and B -> both delivered exactly once, no lost/dup.
      // For legacy loro, run 10 back-to-back simultaneous rounds to stress PeerID allocation.
      await navigateToSession(pageA, a, ctx.workspaceSlug, sessionId)
      await navigateToSession(pageB, b, ctx.workspaceSlug, sessionId)
      const raceRounds = format === 'loro' ? 10 : 1
      const raceTokens: Array<{ tokA: string; tokB: string }> = []
      for (let round = 0; round < raceRounds; round += 1) {
        const tokA = `dual-race-a-${format}-r${round}-${currentCaseRng().uuid().slice(0, 8)}`
        const tokB = `dual-race-b-${format}-r${round}-${currentCaseRng().uuid().slice(0, 8)}`
        raceTokens.push({ tokA, tokB })
        await pageA.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${tokA}]`)
        await pageB.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${tokB}]`)
        await Promise.all([
          pageA.getByTestId('composer-send').click(),
          pageB.getByTestId('composer-send').click()
        ])
      }
      await expect
        .poll(
          async () => {
            const evs = await readAcpEvents(ctx.acpEventLogPath)
            const bad = raceTokens.flatMap(({ tokA, tokB }) => {
              const aCount = evs.filter(
                (e) => e.event === 'prompt-start' && e.marker === tokA
              ).length
              const bCount = evs.filter(
                (e) => e.event === 'prompt-start' && e.marker === tokB
              ).length
              return aCount === 1 && bCount === 1 ? [] : [{ tokA, aCount, tokB, bCount }]
            })
            return bad
          },
          { timeout: format === 'loro' ? 90000 : 35000 }
        )
        .toEqual([])
      // Sweep the virtualized conversation viewport from top to bottom with real wheel
      // input so the scroll engine unpins from bottom and mounts every reply row in order.
      const collectOrderedRaceMarkers = async (page: Page): Promise<string[]> => {
        const pattern = `Echo: \\[MARK:(dual-race-[ab]-${format}-r\\d+-[a-f0-9]+)\\]`
        const viewport = page.locator('[data-conversation-scroll-engine]').first()
        const box = await viewport.boundingBox()
        if (!box) return []
        const cx = box.x + box.width / 2
        const cy = box.y + box.height / 2
        await page.mouse.move(cx, cy)

        const scrollInfo = () =>
          viewport.evaluate((el) => ({
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight
          }))

        // Scroll to the very top first to release follow-bottom pinning.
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
          if (
            info.scrollTop + info.clientHeight >= info.scrollHeight - 2 ||
            info.scrollTop === prevTop
          ) {
            break
          }
          prevTop = info.scrollTop
          await page.mouse.wheel(0, Math.max(250, Math.floor(info.clientHeight * 0.6)))
          await page.waitForTimeout(80)
        }
        await collectMounted()
        return seen
      }
      const expectedRaceMarkers = raceTokens.flatMap(({ tokA, tokB }) => [tokA, tokB]).sort()
      await expect
        .poll(
          async () => {
            const ordA = await collectOrderedRaceMarkers(pageA)
            const sortedA = [...ordA].sort()
            return {
              missing: expectedRaceMarkers.filter((m) => !sortedA.includes(m)),
              extra: sortedA.filter((m) => !expectedRaceMarkers.includes(m))
            }
          },
          { timeout: 60000 }
        )
        .toEqual({ missing: [], extra: [] })
      await expect
        .poll(
          async () => {
            const ordB = await collectOrderedRaceMarkers(pageB)
            const sortedB = [...ordB].sort()
            return {
              missing: expectedRaceMarkers.filter((m) => !sortedB.includes(m)),
              extra: sortedB.filter((m) => !expectedRaceMarkers.includes(m))
            }
          },
          { timeout: 60000 }
        )
        .toEqual({ missing: [], extra: [] })
      // Confirm both desktops converged to the exact same ordered sequence of replies.
      await expect
        .poll(
          async () => {
            const ordA = await collectOrderedRaceMarkers(pageA)
            const ordB = await collectOrderedRaceMarkers(pageB)
            return ordA.length === expectedRaceMarkers.length &&
              ordB.length === expectedRaceMarkers.length &&
              JSON.stringify(ordA) === JSON.stringify(ordB)
              ? 'match'
              : { a: ordA.length, b: ordB.length, expected: expectedRaceMarkers.length }
          },
          { timeout: 30000 }
        )
        .toBe('match')

      // Simultaneous stop from A and B on a held turn.
      const holdBarrier = join(a.tmpRoot, `dual-stop-${format}-${currentCaseRng().uuid()}`)
      const holdToken = `dual-hold-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await pageA
        .locator(COMPOSER_SELECTOR)
        .first()
        .fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
      await pageA.getByTestId('composer-send').click()
      await expect
        .poll(() => existsSync(join(holdBarrier, 'entered')), { timeout: 30000 })
        .toBe(true)
      const stopA = pageA.getByTestId('composer-stop')
      const stopB = pageB.getByTestId('composer-stop')
      await expect(stopA).toBeVisible({ timeout: 20000 })
      await expect(stopB).toBeVisible({ timeout: 20000 })
      await Promise.all([
        stopA.click().catch(() => undefined),
        stopB.click().catch(() => undefined)
      ])
      await expect
        .poll(
          async () =>
            (await readAcpEvents(ctx.acpEventLogPath)).some(
              (ev) => ev.event === 'prompt-end' && ev.stop_reason === 'cancelled'
            ),
          { timeout: 25000 }
        )
        .toBe(true)
      await expect(stopA).toBeHidden({ timeout: 20000 })
      await expect(stopB).toBeHidden({ timeout: 20000 })

      expect(a.pageErrors).toEqual([])
      expect(b.pageErrors).toEqual([])
      expect(a.reactErrors).toEqual([])
      expect(b.reactErrors).toEqual([])
    } catch (error) {
      failed = true
      await a.saveFailureArtifacts(`failure-two-desktops-${format}`, error)
      await b.saveFailureArtifacts(`failure-two-desktops-${format}`, error)
      if (existsSync(ctx.acpEventLogPath)) {
        await cp(
          ctx.acpEventLogPath,
          test.info().outputPath(`acp-events-two-desktops-${format}.jsonl`)
        ).catch(() => undefined)
      }
      const cloudState = await ctx.server.getState().catch(() => ({}))
      await writeFile(
        test.info().outputPath(`cloud-state-two-desktops-${format}.json`),
        JSON.stringify(cloudState, null, 2),
        'utf8'
      ).catch(() => undefined)
      throw error
    } finally {
      await b.dispose(failed)
      await a.dispose(failed)
      await ctx.close()
    }
  })
}

// =========================================================================
// 1. Remote daemon execution (send, stream, stop, queue, attachment, offline -> online)
// =========================================================================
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
      { timeout: 40000, intervals: [150, 300, 500] }
    )
    .toBe(true)
  return parsed as unknown as {
    images: number
    imageDigests: Array<{ byteLen: number; sha256: string }>
    fileDigests: Array<{ name: string; exists: boolean; byteLen: number; sha256: string }>
  }
}

for (const format of ['roost', 'loro'] as const) {
  test(`remote daemon (${format}): send, stream, stop, queue, attachment, and offline-to-online single delivery`, async () => {
    console.log(`[multi:remote-${format}] 1. starting selfhost with remote daemon...`)
    const ctx = await startSharedSelfhost({ startDaemon: true })
    console.log(
      `[multi:remote-${format}] 2. selfhost ready machineId=${ctx.server.readyInfo.machineId} daemonPid=${ctx.server.readyInfo.daemonPid}`
    )
    const d = await createDesktopClient(ctx, `remote-${format}`)
    let failed = false
    try {
      const page = await d.signInAndOpenWorkspace({ roost: format === 'roost' })
      console.log(`[multi:remote-${format}] 3. desktop signed in`)
      await expect.poll(() => d.bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)

      // Select the remote daemon's machine/project/agent (NOT Desktop's embedded local daemon).
      const remoteProjectName = ctx.projectDir.split('/').at(-1)!
      console.log(`[multi:remote-${format}] 4. selecting remote project ${remoteProjectName}`)
      await selectProjectShared(page, remoteProjectName, { timeoutMs: 35000 })
      console.log(`[multi:remote-${format}] 5. remote project selected`)

      const composer = page.locator(COMPOSER_SELECTOR).first()
      const sendButton = page.getByTestId('composer-send')
      const stopButton = page.getByTestId('composer-stop')
      const viewport = page.locator('[data-conversation-scroll-engine]')

      // 1. Send + streaming reply executed by remote daemon.
      const streamToken = `rem-stream-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await composer.fill(`[MARK:${streamToken}]`)
      await expect(sendButton).toBeEnabled({ timeout: 15000 })
      await sendButton.click()
      await expect
        .poll(() => routePath(page), { timeout: 35000 })
        .toMatch(new RegExp(`^/${ctx.workspaceSlug}/sessions/[^/]+$`, 'u'))
      const sessionId = routePath(page).split('/').at(-1)!
      await expect(
        viewport.getByText(`Echo: [MARK:${streamToken}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 35000 })

      // Confirm the prompt actually ran on the REMOTE daemon's ACP event log.
      await expect
        .poll(
          async () =>
            (await readAcpEvents(ctx.acpEventLogPath)).some(
              (ev) => ev.event === 'prompt-start' && ev.marker === streamToken
            ),
          { timeout: 15000 }
        )
        .toBe(true)

      // 2. Streaming hold + Stop on remote daemon.
      const holdBarrier = join(d.tmpRoot, `rem-hold-${format}-${currentCaseRng().uuid()}`)
      const holdToken = `rem-hold-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await composer.fill(`[MARK:${holdToken}] [SCRIPTED:HOLD:${holdBarrier}]`)
      await expect(sendButton).toBeEnabled({ timeout: 15000 })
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
              (ev) => ev.event === 'prompt-end' && ev.stop_reason === 'cancelled'
            ),
          { timeout: 25000 }
        )
        .toBe(true)
      await expect(stopButton).toBeHidden({ timeout: 20000 })

      // 3. Queue on remote daemon.
      const qHoldBarrier = join(d.tmpRoot, `rem-qhold-${format}-${currentCaseRng().uuid()}`)
      const qHoldToken = `rem-qhold-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      const qFollowToken = `rem-qfollow-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await composer.fill(`[MARK:${qHoldToken}] [SCRIPTED:HOLD:${qHoldBarrier}]`)
      await sendButton.click()
      await expect
        .poll(() => existsSync(join(qHoldBarrier, 'entered')), { timeout: 35000 })
        .toBe(true)
      await composer.fill(`[MARK:${qFollowToken}]`)
      await sendButton.click()
      await expect(
        page.locator('[data-message-queue-row]').filter({ hasText: qFollowToken })
      ).toBeVisible({ timeout: 25000 })
      await writeFile(join(qHoldBarrier, 'release'), 'go\n', 'utf8')
      await expect(
        viewport.getByText(`Echo: [MARK:${qFollowToken}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 35000 })

      // 4. Attachments (PNG + text) on remote daemon preserve SHA-256 bytes.
      const pngBytes = makeSolidPng(0x33, 0x66, 0x99)
      const pngSha = sha256Hex(pngBytes)
      const pngPath = join(d.tmpRoot, `rem-${format}.png`)
      const txtBytes = Buffer.from(`remote file ${format} ${currentCaseRng().uuid()}\n`, 'utf8')
      const txtSha = sha256Hex(txtBytes)
      const txtPath = join(d.tmpRoot, `rem-${format}.txt`)
      await writeFile(pngPath, pngBytes)
      await writeFile(txtPath, txtBytes)
      const attMarker = `rem-att-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await page.locator('input[type="file"][multiple]').first().setInputFiles([pngPath, txtPath])
      await composer.fill(`[MARK:${attMarker}] [SCRIPTED:INSPECT_ATTACHMENTS]`)
      await expect(sendButton).toBeEnabled({ timeout: 20000 })
      await sendButton.click()
      const attInfo = await readAttachmentJsonFromViewport(page, attMarker)
      expect(attInfo.images).toBe(1)
      expect(attInfo.imageDigests[0]).toMatchObject({ byteLen: pngBytes.length, sha256: pngSha })
      expect(attInfo.fileDigests[0]).toMatchObject({
        name: `rem-${format}.txt`,
        exists: true,
        byteLen: txtBytes.length,
        sha256: txtSha
      })

      // 5. Remote machine goes offline -> send -> observe UI -> restore online -> delivered exactly once.
      await ctx.server.stopDaemon!()
      const offlineToken = `rem-offline-${format}-${currentCaseRng().uuid().slice(0, 8)}`
      await page.waitForTimeout(1000)
      await composer.fill(`[MARK:${offlineToken}]`)
      const sendEnabledOffline = await sendButton.isEnabled().catch(() => false)
      let uiAfterOfflineSend = ''
      if (sendEnabledOffline) {
        await sendButton.click()
        await page.waitForTimeout(1500)
        uiAfterOfflineSend = (
          await page
            .locator('body')
            .innerText()
            .catch(() => '')
        ).slice(0, 600)
      }
      const inComposerOffline = (await readComposerText(page)).includes(offlineToken)
      const inViewportOffline =
        (await viewport.getByText(offlineToken, { exact: false }).count()) > 0
      const fakeReplyOffline =
        (await viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).count()) > 0
      const stateBeforeRestart = await ctx.server.getState().catch(() => ({}))
      console.log(
        `[multi:remote-${format}] offline state:`,
        JSON.stringify({
          sendEnabledOffline,
          inComposer: inComposerOffline,
          inViewport: inViewportOffline,
          fakeReplyOffline,
          hasOfflineText: /offline|离线|reconnecting|disconnected|pending|queued/i.test(
            uiAfterOfflineSend
          ),
          serverStateKeys: Object.keys(stateBeforeRestart as Record<string, unknown>)
        })
      )
      await writeFile(
        test.info().outputPath(`remote-offline-state-${format}.json`),
        JSON.stringify({ sessionId, offlineToken, stateBeforeRestart }, null, 2),
        'utf8'
      ).catch(() => undefined)
      // Waiting message must stay visible in the session and never falsely appear completed.
      expect(sendEnabledOffline).toBe(true)
      expect(inViewportOffline).toBe(true)
      expect(fakeReplyOffline).toBe(false)

      const restartStartedAt = Date.now()
      await ctx.server.restartDaemon!()
      const restartDoneMs = Date.now() - restartStartedAt
      let deliveredAfterMs: number | null = null
      let acpOfflineCount = 0
      await expect
        .poll(
          async () => {
            const evs = await readAcpEvents(ctx.acpEventLogPath)
            acpOfflineCount = evs.filter(
              (ev) => ev.event === 'prompt-start' && ev.marker === offlineToken
            ).length
            if (acpOfflineCount > 0 && deliveredAfterMs === null) {
              deliveredAfterMs = Date.now() - restartStartedAt
            }
            return acpOfflineCount
          },
          {
            timeout: Number(process.env.LODY_REMOTE_OFFLINE_WAIT_MS ?? 120000),
            intervals: [500, 1000, 2000]
          }
        )
        .toBe(1)
      await expect(
        viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 30000 })
      const finalEvents = await readAcpEvents(ctx.acpEventLogPath)
      const finalAcpOfflineCount = finalEvents.filter(
        (ev) => ev.event === 'prompt-start' && ev.marker === offlineToken
      ).length
      const inViewportAfter = (await viewport.getByText(offlineToken, { exact: false }).count()) > 0
      const viewportOfflineReply = await viewport
        .getByText(`Echo: [MARK:${offlineToken}]`, { exact: false })
        .count()
      console.log(
        `[multi:remote-${format}] after remote online:`,
        JSON.stringify({
          sessionId,
          offlineToken,
          restartDoneMs,
          deliveredAfterMs,
          acpOfflineCount: finalAcpOfflineCount,
          inViewportAfter,
          viewportOfflineReply
        })
      )
      expect(finalAcpOfflineCount).toBe(1)
      expect(inViewportAfter).toBe(true)
      expect(viewportOfflineReply).toBeGreaterThanOrEqual(1)

      expect(d.pageErrors).toEqual([])
      expect(d.reactErrors).toEqual([])
    } catch (error) {
      failed = true
      await d.saveFailureArtifacts(`failure-remote-daemon-${format}`, error)
      if (existsSync(join(ctx.server.dataDir, 'logs'))) {
        await cp(
          join(ctx.server.dataDir, 'logs'),
          test.info().outputPath(`remote-daemon-logs-${format}`),
          { recursive: true }
        ).catch(() => undefined)
      }
      if (existsSync(ctx.acpEventLogPath)) {
        await cp(
          ctx.acpEventLogPath,
          test.info().outputPath(`acp-events-remote-${format}.jsonl`)
        ).catch(() => undefined)
      }
      throw error
    } finally {
      await d.dispose(failed)
      await ctx.close()
    }
  })
}
