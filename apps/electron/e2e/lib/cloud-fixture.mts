import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  expect,
  _electron,
  type ElectronApplication,
  type Page,
  type TestInfo
} from '../../../../e2e/node_modules/@playwright/test'
import {
  assertMessageSendChannel,
  evaluateMessageSendChannel,
  type MessageChannelCheckResult,
  type MessageSendKind,
  type RichMessageReason,
  type SessionFormat
} from './channel-assertions.mts'
import {
  buildMergedTimeline,
  collectEnvironmentInfo,
  formatRerunCommand,
  readAcpEventsFile,
  readGitInfo,
  renderDiagnosisMarkdown,
  waitForCondition,
  type PipelineStageEvent
} from './diagnostics.mts'
import {
  createExternalTunnelProxyGroup,
  invokeExternalControlCommand,
  loadExternalBackendConfig,
  provisionExternalAccount,
  resolveExternalBackendConfigPath,
  signInAndResolvePlaintextWorkspace,
  type ExternalBackendConfig,
  type ExternalControlCommandName,
  type ExternalTunnelProxyGroup,
  type StreamsReadOnlyRejection
} from './external-backend.mts'
import { createFaultProxy, type FaultProxy, type FaultReplayFile } from './fault-proxy.mts'
import { selectProject } from './host-endpoint.mts'
import { checkBackendLiveness } from './preflight.mts'
import { redactText, redactValue } from './redact.mts'
import {
  caseSlug,
  createSeededRng,
  deriveCaseSeed,
  resolveRoundSeed,
  type SeededRng
} from './rng.mts'

export const COMPOSER_SELECTOR = '#chat-prompt, [data-keyboard-nav="composer"]'
export const DEFAULT_RUST_LOG_FILTER =
  process.env.LODY_RECOVERY_RUST_LOG?.trim() ||
  'warn,lody_diagnostics::pipeline=debug,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_client::rpc::roost_write=debug,lody_engine::session_loro::roost=debug,lody_runtime::loro_session_runner=debug,lody_runtime::loro_session_runner::input_queue=debug,lody_runtime::kernel_action_exec=debug,lody_runtime::acp_resume_handover=debug,lody_agent::session=debug'

export interface AcpEvent {
  ts_ms?: number
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
  outcome?: string
  stop_reason?: string
}

export type AcceptanceBackendMode = 'mock' | 'external'

export class EnvFaultError extends Error {
  readonly details: Record<string, unknown>
  constructor(message: string, details: Record<string, unknown>) {
    super(`[ENV_FAULT] ${message}`)
    this.name = 'EnvFaultError'
    this.details = details
  }
}

export interface CloudFixtureOptions {
  testInfo: TestInfo
  specFile: string
  electronDir?: string
  repoRoot?: string
  startDaemon?: boolean
  backend?: AcceptanceBackendMode
  externalConfigPath?: string
  showWindow?: boolean
  /** Opt-in: terminate TLS on the external convex endpoint for /api/query 503 injection. */
  terminateTlsConvex?: boolean
  /** Opt-in: terminate TLS on the external streams gateway for 403 space_read_only injection and gatewayBaseUrl rewrite. */
  terminateTlsStreams?: boolean
}

export interface SharedAcceptanceBackend {
  readonly backend: AcceptanceBackendMode
  readonly url: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly email: string
  readonly password: string
  readonly userId: string
  readonly acpEventLogPath: string
  readonly projectDir: string
  readonly dataDir: string | null
  readonly externalEnv: Record<string, string>
  readonly supportsDaemonLifecycle: boolean
  readonly proxy: ExternalTunnelProxyGroup | null
  readonly server: {
    dataDir: string
    readyInfo: { machineId?: string; daemonPid?: number; [k: string]: unknown }
    getState: () => Promise<unknown>
    stopDaemon?: () => Promise<void>
    restartDaemon?: () => Promise<number>
  } | null
  close(): Promise<void>
}

export interface CloudAcceptanceFixture {
  readonly roundSeed: string
  readonly caseSeed: string
  readonly caseName: string
  readonly runId: string
  readonly rng: SeededRng
  readonly backend: AcceptanceBackendMode
  readonly tmpRoot: string
  readonly dataDir: string
  readonly remoteDataDir: string | null
  readonly acpEventLogPath: string
  readonly consoleLogPath: string
  readonly workspaceId: string
  readonly workspaceSlug: string
  readonly userId: string
  readonly projectDir: string
  readonly email: string
  readonly password: string
  readonly streamsUrl: string
  readonly proxy: FaultProxy
  readonly ports: Record<string, number>
  readonly pageErrors: string[]
  readonly consoleLines: string[]
  readonly artifactDir: string
  /** Underlying mock self-host server handle when backend === 'mock'. */
  readonly mockServer: {
    setBillingEntitlement?: (workspaceId: string, val: unknown) => void
    setMemberRole?: (workspaceId: string, userId: string, role: string) => void
    tombstoneSessionInMeta?: (workspaceId: string, sessionId: string) => Promise<unknown>
    inspectRiverrunState?: () => Promise<{
      metaOnline: boolean
      sessions: Array<Record<string, unknown>>
    }>
    readSessionDocJson?: (sessionId: string, workspaceId?: string) => Promise<unknown>
    getStreamsReadOnlyRejections?: () => StreamsReadOnlyRejection[]
    clearStreamsReadOnlyRejections?: () => void
    reset?: (hard?: boolean) => Promise<unknown>
    stopDaemon?: () => Promise<void>
    restartDaemon?: () => Promise<number>
  } | null
  app?: ElectronApplication
  page?: Page
  hasVisibilityBlockSupport(): boolean
  hasStreamsReadOnlySupport(): boolean
  setStreamsReadOnly(enabled: boolean): void
  getStreamsReadOnlyRejections(): StreamsReadOnlyRejection[]
  clearStreamsReadOnlyRejections(): void
  getTrafficBytes(): number
  hasControl(name: ExternalControlCommandName): boolean
  invokeControl(
    name: ExternalControlCommandName,
    payload: Record<string, unknown>
  ): Promise<unknown>
  markNotApplicable(reason: string): Promise<void>
  launch(options?: { allowOrphanCleanup?: boolean }): Promise<Page>
  closeApp(): Promise<void>
  invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T>
  bridge<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  presetPage(options: { roost: boolean }): Promise<void>
  configure(options?: {
    scriptedAcpArgs?: string[]
    agentName?: string
  }): Promise<{ projectName: string }>
  signInAndOpenWorkspace(options: { roost: boolean }): Promise<Page>
  recordUiEvent(
    stage: string,
    detail?: { sessionId?: string; inputId?: string; marker?: string; [k: string]: unknown }
  ): void
  recordBackendEvent(stage: string, detail?: Record<string, unknown>): void
  waitFor<T>(
    description: string,
    check: () => Promise<T> | T,
    options: { timeoutMs: number; pollMs?: number; isDone?: (value: T) => boolean }
  ): Promise<T>
  readAcpEvents(): Promise<AcpEvent[]>
  readDaemonLines(): Promise<string[]>
  assertSendChannel(options: {
    traceBefore: number
    sessionId?: string
    sessionFormat?: SessionFormat
    kind: MessageSendKind
    richReason?: RichMessageReason
    label?: string
    timeoutMs?: number
  }): Promise<MessageChannelCheckResult>
  readAppServerPid(): Promise<number | null>
  trackPid(label: string, pid: number | null | undefined): void
  getStateSnapshot(): Promise<Record<string, unknown>>
  saveFailureArtifacts(prefix: string, error?: unknown): Promise<string>
  dispose(failed: boolean): Promise<{ strayPids: Array<{ label: string; pid: number }> }>
}

async function readJsonlFiles(dir: string, pattern: RegExp): Promise<string[]> {
  if (!existsSync(dir)) return []
  const files = (await readdir(dir)).filter((name) => pattern.test(name)).sort()
  const contents = await Promise.all(
    files.map((name) => readFile(join(dir, name), 'utf8').catch(() => ''))
  )
  return contents.join('\n').split('\n').filter(Boolean)
}

async function copyLogsRedacted(srcDir: string, destDir: string): Promise<void> {
  if (!existsSync(srcDir)) return
  await mkdir(destDir, { recursive: true })
  const entries = await readdir(srcDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const srcPath = join(srcDir, entry.name)
    const destPath = join(destDir, entry.name)
    if (entry.isDirectory()) {
      await copyLogsRedacted(srcPath, destPath)
    } else if (entry.isFile()) {
      const content = await readFile(srcPath, 'utf8').catch(() => null)
      if (content !== null) {
        await writeFile(destPath, redactText(content), 'utf8').catch(() => undefined)
      }
    }
  }
}

export interface DesktopFailureBundleOptions {
  testInfo: TestInfo
  specFile: string
  prefix: string
  error?: unknown
  app?: ElectronApplication
  dataDir: string
  profileDir: string
  consoleLogPath: string
  acpEventLogPath?: string
  remoteDataDir?: string | null
  backendLogPath?: string
  pageErrors?: string[]
  reactErrors?: string[]
  ports?: Record<string, number>
  electronDir?: string
  repoRoot?: string
  appServerBin?: string
  rustCliBin?: string
  scriptedAcpBin?: string
  backend?: AcceptanceBackendMode
  roundSeed?: string
  extraPageState?: Record<string, unknown>
  /** Hard time budget (ms) for archiving so teardown cannot exceed Playwright's limit. */
  timeoutMs?: number
}

export async function archiveDesktopFailureBundle(
  opts: DesktopFailureBundleOptions
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 12_000
  const electronDir = resolve(
    opts.electronDir ?? process.env.LODY_E2E_APP_DIR ?? join(__dirname, '../..')
  )
  const repoRoot = resolve(opts.repoRoot ?? join(electronDir, '../..'))
  const roundSeed = opts.roundSeed ?? resolveRoundSeed()
  const caseName = opts.testInfo.title
  const caseSeed = deriveCaseSeed(roundSeed, caseName)
  const repeatLabel = process.env.LODY_ACCEPTANCE_REPEAT_INDEX?.trim() || '1'
  const artifactBase = process.env.LODY_ACCEPTANCE_ROUND_DIR?.trim() || opts.testInfo.outputDir
  const artifactDir = join(artifactBase, `${caseSlug(caseName)}-r${repeatLabel}`)
  await mkdir(artifactDir, { recursive: true })

  const envBackend = process.env.LODY_ACCEPTANCE_BACKEND?.trim()
  const backend: AcceptanceBackendMode =
    opts.backend ?? (envBackend === 'external' ? 'external' : 'mock')
  const appServerBin = defaultBin(
    repoRoot,
    'lody-app-server',
    opts.appServerBin ?? process.env.LODY_APP_SERVER_BIN
  )
  const rustCliBin = defaultBin(
    repoRoot,
    'lody',
    opts.rustCliBin ?? (process.env.LODY_PARITY_RUST_BIN || process.env.LODY_RUST_CLI_BIN)
  )
  const scriptedAcpBin =
    opts.scriptedAcpBin?.trim() ||
    process.env.LODY_SCRIPTED_ACP_BIN?.trim() ||
    join(dirname(appServerBin), 'lody-scripted-acp')

  const resolvedErr = opts.error ?? opts.testInfo.error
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

  const git = readGitInfo(repoRoot)
  const rerunCommand = formatRerunCommand({
    seed: roundSeed,
    backend,
    spec: opts.specFile,
    grep: caseName,
    appServerBin,
    rustCliBin,
    scriptedAcpBin,
    electronDir,
    commit: git.commit
  })

  // Flush fast, high-signal artifacts BEFORE slow screenshots/log copies so a hard timeout
  // still leaves actionable evidence on disk.
  await writeFile(join(artifactDir, 'repro.txt'), `${rerunCommand}\n`, 'utf8').catch(
    () => undefined
  )
  const envInfo = collectEnvironmentInfo({
    roundSeed,
    caseSeed,
    caseName,
    repeatIndex: Number(repeatLabel),
    backend,
    git,
    ports: opts.ports ?? {},
    binaries: { appServerBin, rustCliBin, scriptedAcpBin, electronDir },
    rerunCommand
  })
  await writeFile(
    join(artifactDir, 'environment.json'),
    `${JSON.stringify(envInfo, null, 2)}\n`,
    'utf8'
  ).catch(() => undefined)
  if (opts.extraPageState) {
    await writeFile(
      join(artifactDir, 'page-state.json'),
      `${JSON.stringify(redactValue({ windows: [], extra: opts.extraPageState }), null, 2)}\n`,
      'utf8'
    ).catch(() => undefined)
  }

  let archiveTimedOut = false
  let capTimer: ReturnType<typeof setTimeout> | undefined
  const deadlinePromise = new Promise<'timeout'>((resolveCap) => {
    capTimer = setTimeout(() => {
      archiveTimedOut = true
      resolveCap('timeout')
    }, timeoutMs)
  })

  const collectFullBundle = async () => {
    let acpRaw: Record<string, unknown>[] = []
    if (opts.acpEventLogPath && existsSync(opts.acpEventLogPath)) {
      const raw = await readFile(opts.acpEventLogPath, 'utf8').catch(() => '')
      await writeFile(join(artifactDir, 'acp-events.jsonl'), redactText(raw), 'utf8').catch(
        () => undefined
      )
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

    const windowStates: Array<Record<string, unknown>> = []
    for (const [index, win] of (opts.app?.windows() ?? []).entries()) {
      await win
        .screenshot({ path: join(artifactDir, `${opts.prefix}-${index}.png`), timeout: 3000 })
        .catch(() => undefined)
      const html = await win.content().catch(() => '')
      if (html) {
        await writeFile(
          join(artifactDir, `${opts.prefix}-${index}-dom.html`),
          redactText(html),
          'utf8'
        ).catch(() => undefined)
      }
      const text = await win
        .locator('body')
        .innerText({ timeout: 2000 })
        .catch(() => '')
      if (text) {
        await writeFile(
          join(artifactDir, `${opts.prefix}-${index}-text.txt`),
          redactText(text),
          'utf8'
        ).catch(() => undefined)
      }
      const snap = await win
        .evaluate(() => {
          const composer = document.querySelector('#chat-prompt, [data-keyboard-nav="composer"]')
          const composerValue =
            composer instanceof HTMLInputElement || composer instanceof HTMLTextAreaElement
              ? composer.value
              : (composer?.textContent ?? null)
          const composerDisabled =
            composer instanceof HTMLInputElement || composer instanceof HTMLTextAreaElement
              ? composer.disabled
              : composer?.getAttribute('aria-disabled')
          const sendBtn = document.querySelector('[data-testid="composer-send"]')
          const sendDisabled = sendBtn instanceof HTMLButtonElement ? sendBtn.disabled : null
          const bridge = (
            window as unknown as { __LODY_E2E_BRIDGE__?: { getState?: () => unknown } }
          ).__LODY_E2E_BRIDGE__
          return {
            url: window.location.href,
            composerValue,
            composerDisabled,
            sendDisabled,
            toasts: Array.from(
              document.querySelectorAll('[data-sonner-toast], [role="status"]')
            ).map((el) => (el.textContent ?? '').slice(0, 300)),
            bridgeState: bridge?.getState?.() ?? null
          }
        })
        .catch((err) => ({ evalError: err instanceof Error ? err.message : String(err) }))
      windowStates.push({ index, ...snap })
    }

    await writeFile(
      join(artifactDir, 'page-state.json'),
      `${JSON.stringify(
        redactValue({ windows: windowStates, extra: opts.extraPageState ?? null }),
        null,
        2
      )}\n`,
      'utf8'
    ).catch(() => undefined)

    await copyLogsRedacted(join(opts.dataDir, 'logs'), join(artifactDir, 'logs'))
    await copyLogsRedacted(join(opts.profileDir, 'logs'), join(artifactDir, 'main-process-logs'))
    if (opts.remoteDataDir) {
      await copyLogsRedacted(
        join(opts.remoteDataDir, 'logs'),
        join(artifactDir, 'remote-daemon-logs')
      )
    }
    if (existsSync(opts.consoleLogPath)) {
      const raw = await readFile(opts.consoleLogPath, 'utf8').catch(() => '')
      await writeFile(join(artifactDir, 'console.log'), redactText(raw), 'utf8').catch(
        () => undefined
      )
    }
    await writeFile(
      join(artifactDir, 'page-errors.json'),
      `${JSON.stringify(
        {
          pageErrors: (opts.pageErrors ?? []).map(redactText),
          reactErrors: (opts.reactErrors ?? []).map(redactText)
        },
        null,
        2
      )}\n`,
      'utf8'
    ).catch(() => undefined)
    if (opts.backendLogPath && existsSync(opts.backendLogPath)) {
      const raw = await readFile(opts.backendLogPath, 'utf8').catch(() => '')
      await writeFile(join(artifactDir, 'backend.log'), redactText(raw), 'utf8').catch(
        () => undefined
      )
    }

    const daemonLines = await readJsonlFiles(join(opts.dataDir, 'logs'), /^daemon-.*\.jsonl$/)
    const remoteDaemonLines = opts.remoteDataDir
      ? await readJsonlFiles(join(opts.remoteDataDir, 'logs'), /^daemon-.*\.jsonl$/)
      : []
    const { events, diagnosis } = buildMergedTimeline({
      uiEvents: [],
      daemonLines,
      remoteDaemonLines,
      acpEvents: acpRaw,
      proxyRequests: [],
      faultEvents: [],
      backendEvents: [],
      failureError
    })
    await writeFile(
      join(artifactDir, 'timeline.jsonl'),
      `${events.map((e) => JSON.stringify(redactValue(e))).join('\n')}${events.length ? '\n' : ''}`,
      'utf8'
    ).catch(() => undefined)
    await writeFile(
      join(artifactDir, 'diagnosis.json'),
      `${JSON.stringify(redactValue(diagnosis), null, 2)}\n`,
      'utf8'
    ).catch(() => undefined)
    await writeFile(
      join(artifactDir, 'diagnosis.md'),
      redactText(renderDiagnosisMarkdown(diagnosis, rerunCommand)),
      'utf8'
    ).catch(() => undefined)

    console.error(`\n[acceptance-failure] ${caseName}`)
    console.error(`[acceptance-failure] Artifacts: ${artifactDir}`)
    console.error(`[acceptance-failure] Diagnosis: ${diagnosis.summary}`)
    console.error(`[acceptance-failure] Rerun: ${rerunCommand}\n`)
  }

  try {
    await Promise.race([collectFullBundle(), deadlinePromise])
  } finally {
    if (capTimer) clearTimeout(capTimer)
  }

  if (archiveTimedOut) {
    const partialNote = `# Failure Diagnosis (Archive Timed Out After ${timeoutMs}ms)\n\n- Case: ${caseName}\n- Error: ${redactText(failureError ?? 'unknown')}\n- Note: Partial artifacts (repro.txt, environment.json, page-state.json if available) were flushed before deadline.\n\n## Repro Command\n\n\`\`\`bash\n${rerunCommand}\n\`\`\`\n`
    if (!existsSync(join(artifactDir, 'diagnosis.md'))) {
      await writeFile(join(artifactDir, 'diagnosis.md'), partialNote, 'utf8').catch(() => undefined)
    }
    console.error(
      `[acceptance-failure] Archive timed out after ${timeoutMs}ms; partial artifacts at ${artifactDir}`
    )
  }
  return artifactDir
}

export async function closeDesktopApp(
  app: ElectronApplication,
  quitTimeoutMs = 20000,
  options?: { assertCleanExit?: boolean }
): Promise<void> {
  const child = app.process()
  let timedOut = false
  const killTimer = setTimeout(() => {
    timedOut = true
    if (process.platform !== 'win32' && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
        return
      } catch {
        // Fall through to killing the direct child pid.
      }
    }
    try {
      child.kill('SIGKILL')
    } catch {
      // Already exited.
    }
  }, quitTimeoutMs)
  let hardCapTimer: ReturnType<typeof setTimeout> | undefined
  const hardCap = new Promise<void>((resolveCap) => {
    hardCapTimer = setTimeout(() => {
      timedOut = true
      resolveCap()
    }, quitTimeoutMs + 5000)
  })
  try {
    // Guard against Playwright app.close() hanging indefinitely when a child holds pipes open.
    await Promise.race([app.close().catch(() => undefined), hardCap])
  } finally {
    clearTimeout(killTimer)
    if (hardCapTimer) clearTimeout(hardCapTimer)
  }
  if (options?.assertCleanExit) {
    expect(timedOut, `Desktop did not quit within ${quitTimeoutMs}ms`).toBe(false)
    expect(child.signalCode).toBeNull()
    expect(child.exitCode).toBe(0)
  }
}

export async function killElectronHard(app: ElectronApplication): Promise<void> {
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

export interface ViewportScrollMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export interface OrderedMarkerSweepResult {
  markers: string[]
  reachedTop: boolean
  reachedBottom: boolean
  stalledDirection: 'up' | 'down' | null
  topScroll: ViewportScrollMetrics | null
  finalScroll: ViewportScrollMetrics
  upSteps: number
  downSteps: number
  stalledError?: string
}

/**
 * Sweeps a virtualized conversation viewport from top to bottom using real wheel input
 * and collects capture-group-1 matches of `pattern` in first-seen DOM order.
 *
 * Unlike a single-wait `scrollTop === prevTop` check, this helper:
 * - detects top (`scrollTop <= 2`) and bottom (`scrollTop + clientHeight >= scrollHeight - 2`)
 *   strictly from geometry,
 * - accounts for older-message pagination growing `scrollHeight` while scrolling up,
 * - waits for animation frames / metric change after each wheel event, and
 * - reports `stalledDirection` and exact position/dimensions after `maxStallSteps` consecutive
 *   unchanged attempts instead of silently returning a partial sweep.
 */
export async function collectOrderedViewportMarkers(
  page: Page,
  pattern: string,
  options?: {
    selector?: string
    maxUpSteps?: number
    maxDownSteps?: number
    maxStallSteps?: number
    settleTimeoutMs?: number
    throwOnStall?: boolean
  }
): Promise<OrderedMarkerSweepResult> {
  const selector = options?.selector ?? '[data-conversation-scroll-engine]'
  const maxUpSteps = options?.maxUpSteps ?? 80
  const maxDownSteps = options?.maxDownSteps ?? 120
  const maxStallSteps = options?.maxStallSteps ?? 8
  const settleTimeoutMs = options?.settleTimeoutMs ?? 200
  const viewport = page.locator(selector).first()
  const box = await viewport.boundingBox()
  if (!box) {
    const empty: OrderedMarkerSweepResult = {
      markers: [],
      reachedTop: false,
      reachedBottom: false,
      stalledDirection: 'up',
      topScroll: null,
      finalScroll: { scrollTop: 0, scrollHeight: 0, clientHeight: 0 },
      upSteps: 0,
      downSteps: 0,
      stalledError: `Viewport ${selector} has no boundingBox`
    }
    if (options?.throwOnStall) throw new Error(empty.stalledError)
    return empty
  }

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)

  const readScroll = (): Promise<ViewportScrollMetrics> =>
    viewport.evaluate((el) => ({
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight
    }))

  const waitForScrollChange = async (
    before: ViewportScrollMetrics
  ): Promise<ViewportScrollMetrics> => {
    const deadline = Date.now() + settleTimeoutMs
    let cur = await readScroll()
    while (
      Date.now() < deadline &&
      cur.scrollTop === before.scrollTop &&
      cur.scrollHeight === before.scrollHeight
    ) {
      await page.evaluate(
        () =>
          new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      )
      cur = await readScroll()
    }
    return cur
  }

  // Phase 1: Scroll up to the real top (`scrollTop <= 2`), tolerating pagination growth.
  let upSteps = 0
  let upStalls = 0
  let topPaginationChecks = 0
  let reachedTop = false
  let cur = await readScroll()
  while (upSteps < maxUpSteps) {
    if (cur.scrollTop <= 2) {
      // Wait briefly in case older-message pagination expands scrollHeight right at the top.
      const settled = await waitForScrollChange(cur)
      if (settled.scrollTop <= 2 && settled.scrollHeight === cur.scrollHeight) {
        cur = settled
        reachedTop = true
        break
      }
      topPaginationChecks += 1
      if (topPaginationChecks >= maxUpSteps) {
        cur = settled
        break
      }
      cur = settled
      upStalls = 0
      continue
    }
    upSteps += 1
    const delta = -Math.max(800, cur.clientHeight * 2)
    await page.mouse.wheel(0, delta)
    const next = await waitForScrollChange(cur)
    if (next.scrollTop === cur.scrollTop && next.scrollHeight === cur.scrollHeight) {
      upStalls += 1
      if (upStalls >= maxStallSteps) {
        cur = next
        break
      }
    } else {
      upStalls = 0
    }
    cur = next
  }

  const topScroll = { ...cur }
  if (!reachedTop) {
    const stalledError = `Scroll up stalled before top after ${upSteps} steps (${upStalls} consecutive unchanged): scrollTop=${cur.scrollTop}, scrollHeight=${cur.scrollHeight}, clientHeight=${cur.clientHeight}`
    const result: OrderedMarkerSweepResult = {
      markers: [],
      reachedTop: false,
      reachedBottom: false,
      stalledDirection: 'up',
      topScroll,
      finalScroll: cur,
      upSteps,
      downSteps: 0,
      stalledError
    }
    if (options?.throwOnStall) throw new Error(stalledError)
    return result
  }

  // Phase 2: Sweep down to the real bottom (`scrollTop + clientHeight >= scrollHeight - 2`).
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

  let downSteps = 0
  let downStalls = 0
  let reachedBottom = false
  cur = await readScroll()
  while (downSteps < maxDownSteps) {
    await collectMounted()
    if (cur.scrollTop + cur.clientHeight >= cur.scrollHeight - 2) {
      reachedBottom = true
      break
    }
    downSteps += 1
    const delta = Math.max(250, Math.floor(cur.clientHeight * 0.6))
    await page.mouse.wheel(0, delta)
    const next = await waitForScrollChange(cur)
    if (next.scrollTop === cur.scrollTop && next.scrollHeight === cur.scrollHeight) {
      downStalls += 1
      if (downStalls >= maxStallSteps) {
        cur = next
        break
      }
    } else {
      downStalls = 0
    }
    cur = next
  }
  await collectMounted()

  if (!reachedBottom) {
    const stalledError = `Scroll down stalled before bottom after ${downSteps} steps (${downStalls} consecutive unchanged): scrollTop=${cur.scrollTop}, scrollHeight=${cur.scrollHeight}, clientHeight=${cur.clientHeight}, collected=${seen.length}`
    const result: OrderedMarkerSweepResult = {
      markers: seen,
      reachedTop: true,
      reachedBottom: false,
      stalledDirection: 'down',
      topScroll,
      finalScroll: cur,
      upSteps,
      downSteps,
      stalledError
    }
    if (options?.throwOnStall) throw new Error(stalledError)
    return result
  }

  return {
    markers: seen,
    reachedTop: true,
    reachedBottom: true,
    stalledDirection: null,
    topScroll,
    finalScroll: cur,
    upSteps,
    downSteps
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function defaultBin(repoRoot: string, name: string, envVal?: string): string {
  return envVal?.trim() || join(repoRoot, 'apps/cli-rs/target/main-desktop-cloud/debug', name)
}

export async function createCloudAcceptanceFixture(
  options: CloudFixtureOptions
): Promise<CloudAcceptanceFixture> {
  await import('../../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox } = await import('../../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

  const electronDir = resolve(
    options.electronDir ?? process.env.LODY_E2E_APP_DIR ?? join(__dirname, '../..')
  )
  const repoRoot = resolve(options.repoRoot ?? join(electronDir, '../..'))
  const mainEntry = join(electronDir, 'out/main/index.js')
  const executablePath = require('electron') as string
  const appServerBin = defaultBin(repoRoot, 'lody-app-server', process.env.LODY_APP_SERVER_BIN)
  const rustCliBin = defaultBin(
    repoRoot,
    'lody',
    process.env.LODY_PARITY_RUST_BIN || process.env.LODY_RUST_CLI_BIN
  )
  const scriptedAcpBin =
    process.env.LODY_SCRIPTED_ACP_BIN?.trim() || join(dirname(appServerBin), 'lody-scripted-acp')

  const roundSeed = resolveRoundSeed()
  const caseName = options.testInfo.title
  const caseSeed = deriveCaseSeed(roundSeed, caseName)
  const rng = createSeededRng(caseSeed)
  // Unique runId only for temp dir / global isolation; never consumes case PRNG.
  const runId = randomUUID().slice(0, 8)
  const envBackend = process.env.LODY_ACCEPTANCE_BACKEND?.trim()
  const backend: AcceptanceBackendMode =
    options.backend ?? (envBackend === 'external' ? 'external' : 'mock')
  const externalConfigPath = resolveExternalBackendConfigPath(options.externalConfigPath)

  const artifactBase = process.env.LODY_ACCEPTANCE_ROUND_DIR?.trim() || options.testInfo.outputDir
  const repeatLabel = process.env.LODY_ACCEPTANCE_REPEAT_INDEX?.trim() || '1'
  const artifactDir = join(artifactBase, `${caseSlug(caseName)}-r${repeatLabel}`)
  await mkdir(artifactDir, { recursive: true })

  const recordEnvFault = async (
    phase: string,
    message: string,
    details: Record<string, unknown>
  ) => {
    const payload = redactValue({
      kind: 'env_fault',
      phase,
      caseName,
      backend,
      message,
      detectedAt: new Date().toISOString(),
      details
    })
    await writeFile(
      join(artifactDir, 'env-fault.json'),
      `${JSON.stringify(payload, null, 2)}\n`,
      'utf8'
    ).catch(() => undefined)
    throw new EnvFaultError(message, payload as Record<string, unknown>)
  }

  let upstreamPort = 0
  let proxy: FaultProxy
  let externalTunnel: ExternalTunnelProxyGroup | null = null
  let externalConfig: ExternalBackendConfig | null = null
  let externalEndpoints: Array<{ name: string; url: string }> = []
  let portsMap: Record<string, number> = {}

  let server: Awaited<ReturnType<typeof startMobileSelfhostServer>> | null = null
  let workspaceId = ''
  let workspaceSlug = ''
  let userId = ''
  let email = ''
  let password = ''
  let acpEventLogPath = ''
  let projectDir = ''
  let remoteDataDir: string | null = null

  if (backend === 'external') {
    if (!externalConfigPath) {
      throw new Error(
        'LODY_ACCEPTANCE_EXTERNAL_CONFIG (or --external-config) is required when backend=external'
      )
    }
    externalConfig = loadExternalBackendConfig(externalConfigPath)
    externalEndpoints = [
      { name: 'convex', url: externalConfig.convex },
      { name: 'auth', url: externalConfig.auth },
      { name: 'streams', url: externalConfig.streams },
      { name: 'worker', url: externalConfig.worker }
    ]
    const liveness = await checkBackendLiveness(externalEndpoints)
    if (!liveness.ok) {
      await recordEnvFault(
        'before_case',
        'External backend endpoint unreachable before case start',
        {
          liveness
        }
      )
    }

    externalTunnel = await createExternalTunnelProxyGroup(externalConfig, {
      terminateTlsConvex: options.terminateTlsConvex,
      terminateTlsStreams: options.terminateTlsStreams
    })
    portsMap = { ...externalTunnel.ports }
    proxy = {
      port: externalTunnel.ports.convex,
      url: externalTunnel.urls.convex,
      setOffline: (next, reason) => externalTunnel!.setOffline(next, reason),
      isOffline: () => externalTunnel!.isOffline(),
      setBlockVisibility: (next) => externalTunnel!.setBlockVisibility(next),
      getBlockedVisibilityHits: () => externalTunnel!.getBlockedVisibilityHits(),
      getDroppedOrRejected: () => externalTunnel!.getDroppedOrRejected(),
      armRule: (rule) =>
        externalTunnel!.armRule({
          id: rule.id,
          afterCount: rule.afterCount,
          count: rule.count,
          action: 'drop_socket'
        }),
      clearRules: () => {
        externalTunnel!.loadReplay([])
      },
      loadReplay: (events) => externalTunnel!.loadReplay(events),
      getFaultLog: () => externalTunnel!.getFaultLog(),
      getRequestLog: () => {
        const tcpEvents = externalTunnel!.getConnectionLog().map((c) => ({
          seq: c.seq,
          tsMs: c.tsMs,
          tsIso: c.tsIso,
          method: c.phase === 'open' ? 'TCP_OPEN' : 'TCP_CLOSE',
          path: c.endpoint,
          status: c.faultAction ? null : c.phase === 'open' ? 100 : 200,
          durationMs: c.durationMs,
          kind: 'http' as const,
          faultAction: c.faultAction
        }))
        const httpEvents = externalTunnel!.getHttpRequestLog()
        return [...tcpEvents, ...httpEvents].sort((a, b) => a.tsMs - b.tsMs || a.seq - b.seq)
      },
      getStateSummary: () => externalTunnel!.getStateSummary(),
      close: () => externalTunnel!.close()
    }

    const account = await provisionExternalAccount(externalConfig)
    email = account.email
    password = account.password
    const wsInfo = await signInAndResolvePlaintextWorkspace({
      authUrl: externalConfig.auth,
      webOrigin: externalConfig.web,
      caFile: externalConfig.caFile,
      email,
      password
    })
    workspaceId = wsInfo.workspaceId
    workspaceSlug = wsInfo.workspaceSlug
    userId = wsInfo.userId
    acpEventLogPath = join(artifactDir, 'acp-events.jsonl')
    await mkdir(artifactDir, { recursive: true })
    await writeFile(acpEventLogPath, '', { encoding: 'utf8', flag: 'a' })
    projectDir = process.env.LODY_ACCEPTANCE_PROJECT_DIR?.trim() || process.cwd()
  } else {
    proxy = await createFaultProxy(() => upstreamPort)
    server = await startMobileSelfhostServer({
      port: 0,
      httpOnly: true,
      publicUrl: proxy.url,
      startDaemon: options.startDaemon ?? false,
      seedE2ee: false,
      rustBin: options.startDaemon ? rustCliBin : undefined,
      scriptedAcpBin: options.startDaemon ? scriptedAcpBin : undefined
    })
    upstreamPort = Number(new URL(server.internalHttpOrigin).port)
    workspaceId = server.readyInfo.workspaceId
    workspaceSlug = server.readyInfo.workspaceSlug
    userId = server.readyInfo.testAccount.userId
    email = server.readyInfo.testAccount.email
    password = server.readyInfo.testAccount.password
    acpEventLogPath = server.acpEventLogPath
    await mkdir(dirname(acpEventLogPath), { recursive: true })
    await writeFile(acpEventLogPath, '', { encoding: 'utf8', flag: 'a' })
    projectDir = server.projectDir
    remoteDataDir = server.dataDir
    portsMap = { proxyPort: proxy.port, upstreamPort }
  }

  if (process.env.LODY_ACCEPTANCE_REPLAY_FAULTS?.trim()) {
    const replayPath = resolve(process.env.LODY_ACCEPTANCE_REPLAY_FAULTS.trim())
    const parsed = JSON.parse(await readFile(replayPath, 'utf8')) as FaultReplayFile
    if (Array.isArray(parsed.events)) {
      proxy.loadReplay(parsed.events)
    }
  }

  const box = createIsolatedE2eeSandbox()
  if (server) box.own(server.close)
  box.own(() => proxy.close())

  const tmpRoot = box.root
  const dataDir = box.dataDir
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const xdgStateDir = join(tmpRoot, 'xdg-state')
  const consoleLogPath = join(tmpRoot, 'console.log')
  const backendLogPath = join(tmpRoot, 'backend.log')
  await mkdir(homeDir, { recursive: true })
  await mkdir(profileDir, { recursive: true })
  await mkdir(xdgStateDir, { recursive: true })
  await writeFile(
    join(profileDir, 'onboarding-state.json'),
    JSON.stringify({ completed: true }, null, 2),
    'utf8'
  )

  const uiEvents: PipelineStageEvent[] = []
  const backendEvents: PipelineStageEvent[] = []
  const channelChecks: MessageChannelCheckResult[] = []
  let artifactsSaved = false
  const trackedPids = new Map<string, number>()

  const trackPid = (label: string, pid: number | null | undefined) => {
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
      trackedPids.set(`${label}:${pid}`, pid)
    }
  }
  if (server?.readyInfo.daemonPid) {
    trackPid('remote-daemon', server.readyInfo.daemonPid)
  }

  const recordBackendEvent = (stage: string, detail?: Record<string, unknown>) => {
    const tsMs = Date.now()
    const event: PipelineStageEvent = {
      tsMs,
      tsIso: new Date(tsMs).toISOString(),
      source: 'backend',
      stage,
      detail: redactValue(detail ?? {}) as Record<string, unknown>
    }
    backendEvents.push(event)
    void appendFile(backendLogPath, `${JSON.stringify(event)}\n`).catch(() => undefined)
  }
  recordBackendEvent('fixture_started', {
    backend,
    upstreamPort,
    proxyPort: proxy.port,
    roundSeed,
    caseSeed
  })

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

  const readAcpEvents = async (): Promise<AcpEvent[]> =>
    readAcpEventsFile<AcpEvent>(acpEventLogPath)

  const readAppServerPid = async (): Promise<number | null> => {
    const metaPath = join(dataDir, 'run', 'app-server.json')
    if (!existsSync(metaPath)) return null
    try {
      const raw = JSON.parse(await readFile(metaPath, 'utf8')) as { pid?: unknown }
      const pid =
        typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : null
      if (pid) trackPid('app-server', pid)
      return pid
    } catch {
      return null
    }
  }

  const fixture: CloudAcceptanceFixture = {
    roundSeed,
    caseSeed,
    caseName,
    runId,
    rng,
    backend,
    tmpRoot,
    dataDir,
    remoteDataDir,
    acpEventLogPath,
    consoleLogPath,
    workspaceId,
    workspaceSlug,
    userId,
    projectDir,
    email,
    password,
    streamsUrl: backend === 'external' ? externalTunnel!.urls.streams : proxy.url,
    proxy,
    ports: portsMap,
    pageErrors: [],
    consoleLines: [],
    artifactDir,
    mockServer: server as CloudAcceptanceFixture['mockServer'],
    hasVisibilityBlockSupport() {
      return backend === 'mock' || Boolean(externalTunnel?.terminatesTlsConvex)
    },
    hasStreamsReadOnlySupport() {
      return backend === 'mock' || Boolean(externalTunnel?.terminatesTlsStreams)
    },
    setStreamsReadOnly(enabled) {
      if (backend === 'external') {
        externalTunnel?.setStreamsReadOnly(enabled)
      }
    },
    getStreamsReadOnlyRejections() {
      if (backend === 'external') {
        return externalTunnel?.getStreamsReadOnlyRejections() ?? []
      }
      return (
        (server as CloudAcceptanceFixture['mockServer'])?.getStreamsReadOnlyRejections?.() ?? []
      )
    },
    clearStreamsReadOnlyRejections() {
      if (backend === 'external') {
        externalTunnel?.clearStreamsReadOnlyRejections()
        return
      }
      ;(server as CloudAcceptanceFixture['mockServer'])?.clearStreamsReadOnlyRejections?.()
    },
    getTrafficBytes() {
      return externalTunnel ? externalTunnel.getTrafficBytes() : 0
    },
    hasControl(name) {
      if (backend === 'mock') {
        const mock = server as CloudAcceptanceFixture['mockServer']
        return typeof mock?.[name] === 'function'
      }
      const cmd = externalConfig?.controlCommands?.[name]
      return Boolean(cmd && cmd.length > 0)
    },
    async invokeControl(name, payload) {
      if (backend === 'mock') {
        const mock = server as CloudAcceptanceFixture['mockServer']
        if (name === 'setBillingEntitlement') {
          if (typeof mock?.setBillingEntitlement !== 'function') {
            throw new Error('mockServer.setBillingEntitlement is unavailable')
          }
          mock.setBillingEntitlement(String(payload.workspaceId ?? workspaceId), payload.value)
          return { ok: true }
        }
        if (name === 'setMemberRole') {
          if (typeof mock?.setMemberRole !== 'function') {
            throw new Error('mockServer.setMemberRole is unavailable')
          }
          mock.setMemberRole(
            String(payload.workspaceId ?? workspaceId),
            String(payload.userId ?? userId),
            String(payload.role)
          )
          return { ok: true }
        }
        if (name === 'tombstoneSessionInMeta') {
          if (typeof mock?.tombstoneSessionInMeta !== 'function') {
            throw new Error('mockServer.tombstoneSessionInMeta is unavailable')
          }
          return mock.tombstoneSessionInMeta(
            String(payload.workspaceId ?? workspaceId),
            String(payload.sessionId)
          )
        }
        if (name === 'inspectRiverrunState') {
          if (typeof mock?.inspectRiverrunState !== 'function') {
            throw new Error('mockServer.inspectRiverrunState is unavailable')
          }
          return mock.inspectRiverrunState()
        }
        if (name === 'readSessionDocJson') {
          if (typeof mock?.readSessionDocJson !== 'function') {
            throw new Error('mockServer.readSessionDocJson is unavailable')
          }
          return mock.readSessionDocJson(
            String(payload.sessionId),
            typeof payload.workspaceId === 'string' ? payload.workspaceId : workspaceId
          )
        }
      }
      if (!externalConfig) {
        throw new Error(`external config missing for controlCommands.${name}`)
      }
      return invokeExternalControlCommand(externalConfig, name, {
        workspaceId,
        userId,
        ...payload
      })
    },
    async markNotApplicable(reason) {
      await mkdir(artifactDir, { recursive: true })
      await writeFile(
        join(artifactDir, 'not-applicable.json'),
        `${JSON.stringify({ status: 'not_applicable', backend, caseName, reason, recordedAt: new Date().toISOString() }, null, 2)}\n`,
        'utf8'
      )
      options.testInfo.annotations.push({ type: 'not_applicable', description: reason })
    },
    readAcpEvents,
    readAppServerPid,
    trackPid,
    recordUiEvent(stage, detail) {
      const tsMs = Date.now()
      const { sessionId, inputId, marker, ...rest } = detail ?? {}
      uiEvents.push({
        tsMs,
        tsIso: new Date(tsMs).toISOString(),
        source: 'ui',
        stage,
        sessionId: typeof sessionId === 'string' ? sessionId : undefined,
        inputId: typeof inputId === 'string' ? inputId : undefined,
        marker: typeof marker === 'string' ? marker : undefined,
        detail:
          Object.keys(rest).length > 0 ? (redactValue(rest) as Record<string, unknown>) : undefined
      })
    },
    recordBackendEvent,
    async getStateSnapshot() {
      const appServerPid = await readAppServerPid()
      const acpEvents = await readAcpEvents()
      let route: string | undefined
      if (fixture.page) {
        try {
          route = new URL(fixture.page.url()).hash.slice(1)
        } catch {
          route = undefined
        }
      }
      return {
        route,
        appServerPid,
        proxy: proxy.getStateSummary(),
        acpEventCount: acpEvents.length,
        lastAcpEvents: acpEvents.slice(-5),
        pageErrorCount: fixture.pageErrors.length,
        lastUiEvents: uiEvents.slice(-5)
      }
    },
    async waitFor(description, check, waitOpts) {
      return waitForCondition(description, check, {
        ...waitOpts,
        getState: () => fixture.getStateSnapshot()
      })
    },
    async launch(launchOpts?: { allowOrphanCleanup?: boolean }) {
      // On Unix, omit LODY_E2E_LOCAL_CLI_HOST_PORT so Electron and CLI share a per-dataDir Unix socket
      // with zero probe-then-bind port race. On Windows, use a unique named pipe.
      const hostEndpointEnv: Record<string, string> =
        process.platform === 'win32'
          ? { LODY_E2E_LOCAL_CLI_HOST_PIPE: String.raw`\\.\pipe\lody-e2e-${runId}-${Date.now()}` }
          : {}
      const effectiveCaFile =
        externalConfig && externalTunnel?.terminatesTlsConvex && externalConfig.tlsProxyCaFile
          ? externalConfig.tlsProxyCaFile
          : externalConfig?.caFile
      const externalEnv: Record<string, string> =
        backend === 'external' && externalTunnel && externalConfig && effectiveCaFile
          ? {
              LODY_E2E_SELFHOST_URL: externalTunnel.urls.convex,
              LODY_E2E_SELFHOST_SITE_URL: externalTunnel.urls.auth,
              LODY_E2E_SELFHOST_WORKER_URL: externalTunnel.urls.worker,
              LODY_E2E_SELFHOST_STREAMS_URL: externalTunnel.urls.streams,
              LODY_E2E_CA_CERT: effectiveCaFile,
              NODE_EXTRA_CA_CERTS: effectiveCaFile,
              SSL_CERT_FILE: externalConfig.caFile
            }
          : {
              LODY_E2E_SELFHOST_URL: proxy.url
            }
      const env = box.env({
        ...hostEndpointEnv,
        HOME: homeDir,
        XDG_STATE_HOME: xdgStateDir,
        LODY_PLATFORM: 'cloud',
        LODY_DESKTOP_APP_SERVER: '1',
        LODY_CLI_RUNTIME: 'rust-strict',
        LODY_E2E: '1',
        // Default to hidden on macOS (avoids stealing focus) and headed desktops;
        // default to shown under headless Linux Xvfb so Chromium does not throttle
        // hidden-window compositor/wheel frames.
        ...(options.showWindow === true ||
        process.env.LODY_E2E_SHOW_WINDOW === '1' ||
        (options.showWindow !== false &&
          process.env.LODY_E2E_SHOW_WINDOW !== '0' &&
          process.platform === 'linux' &&
          !process.env.DISPLAY)
          ? { LODY_E2E_SHOW_WINDOW: '1' }
          : {}),
        ...externalEnv,
        LODY_E2EE_DEV_CUSTODY: '1',
        LODY_APP_SERVER_BIN: appServerBin,
        LODY_RUST_CLI_BIN: rustCliBin,
        LODY_PARITY_RUST_BIN: rustCliBin,
        LODY_SCRIPTED_ACP_BIN: scriptedAcpBin,
        LODY_ELECTRON_USER_DATA_DIR: profileDir,
        LODY_ELECTRON_PLAINTEXT_AUTH_STORAGE: '1',
        LODY_ELECTRON_DISABLE_SHELL_ENV: '1',
        LODY_ELECTRON_DISABLE_SYSTEM_PROXY_ENV: '1',
        RUST_LOG: process.env.RUST_LOG?.trim() || DEFAULT_RUST_LOG_FILTER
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
      trackPid('electron', app.process().pid)
      const electronCtx = app.context()
      electronCtx.on('weberror', (err) => {
        fixture.pageErrors.push(redactText(err.error().message))
      })
      electronCtx.on('console', (msg) => {
        const line = `[${new Date().toISOString()}][${msg.type()}] ${redactText(msg.text())}`
        fixture.consoleLines.push(line)
        void appendFile(consoleLogPath, `${line}\n`).catch(() => undefined)
      })

      const page = await app.firstWindow({ timeout: 60000 })
      fixture.page = page
      page.on('dialog', (dialog) => {
        const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
        void action.catch(() => undefined)
      })
      await fixture.waitFor(
        'window.ipc preload bridge ready',
        () => page.evaluate(() => Boolean(Reflect.get(window, 'ipc'))),
        { timeoutMs: 30000 }
      )
      if (launchOpts?.allowOrphanCleanup) {
        try {
          await fixture.waitFor(
            'app-server bridge ready (spawned)',
            async () => {
              const status = await fixture
                .invoke<{ active?: boolean; bridgeReady?: boolean; ownership?: string }>(
                  'app.getAppServerBridgeStatus'
                )
                .catch(() => null)
              return Boolean(
                status?.active && status?.bridgeReady && status?.ownership === 'spawned'
              )
            },
            { timeoutMs: 10000 }
          )
        } catch {
          const orphanPid = await readAppServerPid()
          recordBackendEvent('orphan_cleanup_after_sigkill', { orphanPid })
          await closeDesktopApp(fixture.app!).catch(() => undefined)
          fixture.app = undefined
          if (orphanPid !== null) {
            try {
              process.kill(orphanPid, 'SIGKILL')
            } catch {
              // Already exited.
            }
          }
          return await fixture.launch()
        }
      } else {
        await fixture.waitFor(
          'app-server bridge ready (spawned)',
          async () => {
            const status = await fixture
              .invoke<{ active?: boolean; bridgeReady?: boolean; ownership?: string }>(
                'app.getAppServerBridgeStatus'
              )
              .catch(() => null)
            return Boolean(status?.active && status?.bridgeReady && status?.ownership === 'spawned')
          },
          { timeoutMs: 30000 }
        )
      }
      await readAppServerPid()
      expect(await fixture.invoke('app.getAppServerCutoverSwitch')).toMatchObject({
        enabled: true,
        cloudCanonicalEnabled: true
      })
      return page
    },
    async closeApp() {
      if (fixture.app) {
        await closeDesktopApp(fixture.app).catch(() => undefined)
        fixture.app = undefined
        fixture.page = undefined
      }
    },
    async invoke<T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T> {
      const page = fixture.page!
      await fixture.waitFor(
        `window.ipc ready before invoking ${ipcChannel}`,
        () => page.evaluate(() => Boolean(Reflect.get(window, 'ipc'))),
        { timeoutMs: 15000 }
      )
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
      await fixture.waitFor(
        'window.ipc ready after page reload',
        () => page.evaluate(() => Boolean(Reflect.get(window, 'ipc'))),
        { timeoutMs: 30000 }
      )
    },
    async configure(configOpts?: { scriptedAcpArgs?: string[]; agentName?: string }) {
      const page = fixture.page!
      await fixture.waitFor('agent store ready', () => fixture.bridge('isAgentStoreReady'), {
        timeoutMs: 25000
      })
      const project = await fixture.bridge<{ name: string }>('addLocalProject', projectDir)
      await fixture.bridge('seedCustomAgent', {
        name: configOpts?.agentName ?? 'Desktop Scripted ACP',
        command: scriptedAcpBin,
        args: [...(configOpts?.scriptedAcpArgs ?? []), '--event-log', acpEventLogPath]
      })
      await selectProject(page, project.name)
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
      await fixture.waitFor(
        'renderer runtimeReady after sign-in',
        () =>
          page.evaluate(() =>
            Boolean(
              (
                window as unknown as {
                  __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
                }
              ).__LODY_E2E_BRIDGE__?.getState().runtimeReady
            )
          ),
        { timeoutMs: 45000 }
      )
      await fixture.bridge('navigate', `/${workspaceSlug}/chat`)
      await fixture.waitFor(
        `workspace ${workspaceId} active and runtimeReady`,
        async () => {
          const state = await fixture
            .bridge<{ workspaceId?: string; runtimeReady?: boolean }>('getState')
            .catch(() => null)
          return state?.workspaceId === workspaceId && state?.runtimeReady === true
        },
        { timeoutMs: 45000 }
      )
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async readDaemonLines() {
      return readJsonlFiles(join(dataDir, 'logs'), /^daemon-.*\.jsonl$/)
    },
    async assertSendChannel(checkOpts) {
      // Wait for an explicit send-request completion in the daemon trace before judging
      // channel choice so an earlier metadata desktopWorkspace.commit does not race ahead
      // of an in-flight input/submit (e.g. slow backend reply completing after prompt-start).
      const waitBudgetMs = checkOpts.timeoutMs ?? 15000
      let latestSlice: string[] = []
      await fixture
        .waitFor(
          `send channel outcome in daemon trace for "${checkOpts.label ?? checkOpts.sessionId ?? 'message-send'}"`,
          async () => {
            latestSlice = (await fixture.readDaemonLines()).slice(checkOpts.traceBefore)
            const probe = evaluateMessageSendChannel({
              daemonLines: latestSlice,
              sessionId: checkOpts.sessionId,
              sessionFormat: checkOpts.sessionFormat,
              kind: checkOpts.kind,
              richReason: checkOpts.richReason,
              label: checkOpts.label
            })
            return probe.hasDefinitiveOutcome
          },
          { timeoutMs: waitBudgetMs, pollMs: 100 }
        )
        .catch(() => undefined)
      latestSlice = (await fixture.readDaemonLines()).slice(checkOpts.traceBefore)
      const result = assertMessageSendChannel({
        daemonLines: latestSlice,
        sessionId: checkOpts.sessionId,
        sessionFormat: checkOpts.sessionFormat,
        kind: checkOpts.kind,
        richReason: checkOpts.richReason,
        label: checkOpts.label
      })
      channelChecks.push(result)
      if (result.reportTag) {
        options.testInfo.annotations.push({
          type: result.status === 'allowed_legacy_rich' ? 'legacy-channel-allowed' : 'send-channel',
          description: result.reportTag
        })
        console.log(`[send-channel] ${result.reportTag}`)
      }
      return result
    },
    async saveFailureArtifacts(prefix: string, error?: unknown) {
      artifactsSaved = true
      await mkdir(artifactDir, { recursive: true })
      const resolvedErr = error ?? options.testInfo.error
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
      const git = readGitInfo(repoRoot)
      const faultEvents = proxy.getFaultLog()
      const faultReplayPath = join(artifactDir, 'fault-sequence.json')
      const replayPayload: FaultReplayFile = {
        schemaVersion: 1,
        recordedAt: new Date().toISOString(),
        seed: roundSeed,
        caseName,
        events: faultEvents
      }
      await writeFile(faultReplayPath, `${JSON.stringify(replayPayload, null, 2)}\n`, 'utf8')
      await writeFile(
        join(artifactDir, 'fault-replay.json'),
        `${JSON.stringify({ ...replayPayload, passed: false, faultCount: faultEvents.length }, null, 2)}\n`,
        'utf8'
      )

      const rerunCommand = formatRerunCommand({
        seed: roundSeed,
        backend,
        externalConfigPath,
        spec: options.specFile,
        grep: caseName,
        appServerBin,
        rustCliBin,
        scriptedAcpBin,
        electronDir,
        commit: git.commit,
        replayFaultsPath: faultEvents.length > 0 ? faultReplayPath : undefined
      })
      await writeFile(join(artifactDir, 'repro.txt'), `${rerunCommand}\n`, 'utf8')

      // Capture all window screenshots + DOM structure + body text snapshot.
      for (const [index, win] of (fixture.app?.windows() ?? []).entries()) {
        await win
          .screenshot({ path: join(artifactDir, `${prefix}-${index}.png`), timeout: 5000 })
          .catch(() => undefined)
        const html = await win.content().catch(() => '')
        if (html) {
          await writeFile(
            join(artifactDir, `${prefix}-${index}-dom.html`),
            redactText(html),
            'utf8'
          ).catch(() => undefined)
        }
        const text = await win
          .locator('body')
          .innerText({ timeout: 3000 })
          .catch(() => '')
        if (text) {
          await writeFile(
            join(artifactDir, `${prefix}-${index}-text.txt`),
            redactText(text),
            'utf8'
          ).catch(() => undefined)
        }
      }

      if (channelChecks.length > 0) {
        await writeFile(
          join(artifactDir, 'channel-report.json'),
          `${JSON.stringify(channelChecks, null, 2)}\n`,
          'utf8'
        ).catch(() => undefined)
      }
      // Copy main-process + local app-server logs (redacted).
      await copyLogsRedacted(join(dataDir, 'logs'), join(artifactDir, 'logs'))
      await copyLogsRedacted(join(profileDir, 'logs'), join(artifactDir, 'main-process-logs'))

      // Copy remote daemon logs when present.
      if (remoteDataDir) {
        await copyLogsRedacted(join(remoteDataDir, 'logs'), join(artifactDir, 'remote-daemon-logs'))
      }

      if (existsSync(consoleLogPath)) {
        const raw = await readFile(consoleLogPath, 'utf8').catch(() => '')
        await writeFile(join(artifactDir, 'console.log'), redactText(raw), 'utf8').catch(
          () => undefined
        )
      }
      await writeFile(
        join(artifactDir, 'page-errors.json'),
        `${JSON.stringify(fixture.pageErrors.map(redactText), null, 2)}\n`,
        'utf8'
      )

      let acpRaw: Record<string, unknown>[] = []
      if (acpEventLogPath && existsSync(acpEventLogPath)) {
        const raw = await readFile(acpEventLogPath, 'utf8').catch(() => '')
        await writeFile(join(artifactDir, 'acp-events.jsonl'), redactText(raw), 'utf8').catch(
          () => undefined
        )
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

      const proxyRequests = proxy.getRequestLog()
      await writeFile(
        join(artifactDir, 'proxy-requests.jsonl'),
        `${proxyRequests.map((r) => JSON.stringify(r)).join('\n')}${proxyRequests.length ? '\n' : ''}`,
        'utf8'
      )

      if (existsSync(backendLogPath)) {
        const raw = await readFile(backendLogPath, 'utf8').catch(() => '')
        await writeFile(join(artifactDir, 'backend.log'), redactText(raw), 'utf8').catch(
          () => undefined
        )
      }

      const envInfo = collectEnvironmentInfo({
        roundSeed,
        caseSeed,
        caseName,
        runId,
        repeatIndex: Number(repeatLabel),
        backend,
        git,
        ports: fixture.ports,
        binaries: { appServerBin, rustCliBin, scriptedAcpBin, electronDir },
        rerunCommand
      })
      await writeFile(
        join(artifactDir, 'environment.json'),
        `${JSON.stringify(envInfo, null, 2)}\n`,
        'utf8'
      )

      const daemonLines = await readJsonlFiles(join(dataDir, 'logs'), /^daemon-.*\.jsonl$/)
      const remoteDaemonLines = remoteDataDir
        ? await readJsonlFiles(join(remoteDataDir, 'logs'), /^daemon-.*\.jsonl$/)
        : []
      const { events, diagnosis } = buildMergedTimeline({
        uiEvents,
        daemonLines,
        remoteDaemonLines,
        acpEvents: acpRaw,
        proxyRequests,
        faultEvents,
        backendEvents,
        failureError
      })
      await writeFile(
        join(artifactDir, 'timeline.jsonl'),
        `${events.map((e) => JSON.stringify(redactValue(e))).join('\n')}${events.length ? '\n' : ''}`,
        'utf8'
      )
      await writeFile(
        join(artifactDir, 'diagnosis.json'),
        `${JSON.stringify(redactValue(diagnosis), null, 2)}\n`,
        'utf8'
      )
      await writeFile(
        join(artifactDir, 'diagnosis.md'),
        redactText(renderDiagnosisMarkdown(diagnosis, rerunCommand)),
        'utf8'
      )

      console.error(`\n[acceptance-failure] ${caseName}`)
      console.error(`[acceptance-failure] Artifacts: ${artifactDir}`)
      console.error(`[acceptance-failure] Diagnosis: ${diagnosis.summary}`)
      console.error(`[acceptance-failure] Rerun: ${rerunCommand}\n`)
      return artifactDir
    },
    async dispose(failed: boolean) {
      const testDidNotPass =
        failed ||
        (options.testInfo.status !== undefined &&
          options.testInfo.status !== options.testInfo.expectedStatus)
      if (testDidNotPass && !artifactsSaved) {
        // Ensure artifacts are archived even when Playwright hard-times-out and skips catch blocks.
        await fixture.saveFailureArtifacts('teardown-failure').catch(() => undefined)
      }
      if (!artifactsSaved) {
        // Persist fault-replay.json on passed cases too so reviewers can verify faults actually fired.
        const faultEvents = proxy.getFaultLog()
        const replayPayload: FaultReplayFile & { passed: boolean; faultCount: number } = {
          schemaVersion: 1,
          recordedAt: new Date().toISOString(),
          seed: roundSeed,
          caseName,
          events: faultEvents,
          passed: !testDidNotPass,
          faultCount: faultEvents.length
        }
        await mkdir(artifactDir, { recursive: true }).catch(() => undefined)
        await writeFile(
          join(artifactDir, 'fault-replay.json'),
          `${JSON.stringify(replayPayload, null, 2)}\n`,
          'utf8'
        ).catch(() => undefined)
      }
      proxy.setOffline(false, 'dispose')
      if (fixture.app) {
        await closeDesktopApp(fixture.app).catch(() => undefined)
        fixture.app = undefined
      }
      // Check backend liveness BEFORE tearing down the mock server or sandbox.
      let mockBackendEnvFault:
        | { name: string; url: string; alive: boolean; error?: string }[]
        | null = null
      if (backend === 'mock' && server) {
        const liveness = await checkBackendLiveness([
          { name: 'mock', url: server.internalHttpOrigin }
        ])
        if (!liveness.ok) {
          mockBackendEnvFault = liveness.endpoints
        }
      }
      await box.close().catch(() => undefined)

      // Check for lingering tracked processes after teardown.
      const strayPids: Array<{ label: string; pid: number }> = []
      for (const [key, pid] of trackedPids.entries()) {
        if (isPidAlive(pid)) {
          strayPids.push({ label: key.split(':')[0]!, pid })
          try {
            process.kill(pid, 'SIGKILL')
          } catch {
            // Already exited.
          }
        }
      }
      if (strayPids.length > 0 || failed) {
        await mkdir(artifactDir, { recursive: true })
        await writeFile(
          join(artifactDir, 'stray-processes.json'),
          `${JSON.stringify({ strayPids, checkedAt: new Date().toISOString() }, null, 2)}\n`,
          'utf8'
        ).catch(() => undefined)
      }
      if (!failed && !mockBackendEnvFault && process.env.LODY_E2E_KEEP_TMP !== '1') {
        await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
      }
      if (mockBackendEnvFault) {
        await recordEnvFault('after_case', 'Mock backend server died during or after case', {
          endpoints: mockBackendEnvFault
        })
      }
      if (backend === 'external' && externalEndpoints.length > 0) {
        const liveness = await checkBackendLiveness(externalEndpoints)
        if (!liveness.ok) {
          await recordEnvFault(
            'after_case',
            'External backend endpoint died during or after case',
            {
              liveness
            }
          )
        }
      }
      return { strayPids }
    }
  }
  return fixture
}

/**
 * Shared backend lifecycle helper for multi-client specs (e.g. two desktops sharing one account/workspace).
 * Routes both `mock` and `external` modes through the public fixture layer so specs never import
 * `startMobileSelfhostServer` directly.
 */
export async function createSharedAcceptanceBackend(options: {
  startDaemon?: boolean
  backend?: AcceptanceBackendMode
  externalConfigPath?: string
  repoRoot?: string
  rustCliBin?: string
  scriptedAcpBin?: string
}): Promise<SharedAcceptanceBackend> {
  const repoRoot = options.repoRoot ?? resolve(__dirname, '../../../..')
  const backend: AcceptanceBackendMode =
    options.backend ??
    (process.env.LODY_ACCEPTANCE_BACKEND?.trim() === 'external' ? 'external' : 'mock')

  if (backend === 'external') {
    const externalConfigPath = resolveExternalBackendConfigPath(options.externalConfigPath)
    if (!externalConfigPath) {
      throw new Error(
        'LODY_ACCEPTANCE_EXTERNAL_CONFIG (or --external-config) is required when backend=external'
      )
    }
    const externalConfig = loadExternalBackendConfig(externalConfigPath)
    const externalTunnel = await createExternalTunnelProxyGroup(externalConfig)
    const account = await provisionExternalAccount(externalConfig)
    const wsInfo = await signInAndResolvePlaintextWorkspace({
      authUrl: externalConfig.auth,
      webOrigin: externalConfig.web,
      caFile: externalConfig.caFile,
      email: account.email,
      password: account.password
    })
    const externalEnv: Record<string, string> = {
      LODY_E2E_SELFHOST_URL: externalTunnel.urls.convex,
      LODY_E2E_SELFHOST_SITE_URL: externalTunnel.urls.auth,
      LODY_E2E_SELFHOST_WORKER_URL: externalTunnel.urls.worker,
      LODY_E2E_SELFHOST_STREAMS_URL: externalTunnel.urls.streams,
      LODY_E2E_CA_CERT: externalConfig.caFile,
      NODE_EXTRA_CA_CERTS: externalConfig.caFile,
      SSL_CERT_FILE: externalConfig.caFile
    }
    const sharedTempDir = mkdtempSync(join(tmpdir(), 'lody-acc-shared-'))
    const acpEventLogPath = join(sharedTempDir, 'acp-events.jsonl')
    writeFileSync(acpEventLogPath, '', 'utf8')
    return {
      backend: 'external',
      url: externalTunnel.urls.convex,
      workspaceId: wsInfo.workspaceId,
      workspaceSlug: wsInfo.workspaceSlug,
      email: account.email,
      password: account.password,
      userId: wsInfo.userId,
      acpEventLogPath,
      projectDir: process.env.LODY_ACCEPTANCE_PROJECT_DIR?.trim() || process.cwd(),
      dataDir: null,
      externalEnv,
      supportsDaemonLifecycle: false,
      proxy: externalTunnel,
      server: null,
      async close() {
        await externalTunnel.close()
        if (process.env.LODY_E2E_KEEP_TMP !== '1') {
          await rm(sharedTempDir, { recursive: true, force: true }).catch(() => undefined)
        }
      }
    }
  }

  await import('../../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const defaultTargetBin = (name: string) =>
    join(repoRoot, 'apps/cli-rs/target/main-desktop-cloud/debug', name)
  const rustCliBin =
    options.rustCliBin ||
    process.env.LODY_PARITY_RUST_BIN?.trim() ||
    process.env.LODY_RUST_CLI_BIN?.trim() ||
    defaultTargetBin('lody')
  const scriptedAcpBin =
    options.scriptedAcpBin ||
    process.env.LODY_SCRIPTED_ACP_BIN?.trim() ||
    join(dirname(rustCliBin), 'lody-scripted-acp')
  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: options.startDaemon ?? false,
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

  await mkdir(dirname(server.acpEventLogPath), { recursive: true })
  await writeFile(server.acpEventLogPath, '', { encoding: 'utf8', flag: 'a' })
  return {
    backend: 'mock',
    url,
    workspaceId,
    workspaceSlug,
    email,
    password,
    userId,
    acpEventLogPath: server.acpEventLogPath,
    projectDir: server.projectDir,
    dataDir: server.dataDir,
    externalEnv: {},
    supportsDaemonLifecycle: Boolean(options.startDaemon),
    proxy: null,
    server: server as unknown as SharedAcceptanceBackend['server'],
    async close() {
      requests.unsubscribe(observe)
      await server.close()
    }
  }
}
