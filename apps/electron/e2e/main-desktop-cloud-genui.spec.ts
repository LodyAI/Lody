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
const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug,lody_client::roost_index_client=debug,lody_engine::session_loro::roost=debug'

const FORBIDDEN_ROOST_READ_SEND_OPS: RegExp[] = [
  /^next[A-Z]/,
  /^roost(Read|Observe|Accept|Replace|Count|Lookup|Compare|Apply|Respond|Send|Stop|Cancel)/
]

const SAMPLE_PREVIEW_A =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAIAAAD38zoCAAAADklEQVR42mNk+M9AFAAABVABAf7H0W0AAAAASUVORK5CYII='
const SAMPLE_PREVIEW_B =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAFCAIAAAD38zoCAAAAEElEQVR42mNgYGD4z0AUAAAFUAEB/sfRbQAAAABJRU5ErkJggg=='

test.setTimeout(240000)

interface TraceRecord {
  target?: unknown
  message?: unknown
  method?: unknown
  workspace_id?: unknown
  session_id?: unknown
  fields?: Record<string, unknown>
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

function isForbiddenRoostFallbackOp(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const stripped = trimmed.includes('.') ? trimmed.slice(trimmed.indexOf('.') + 1) : trimmed
  return FORBIDDEN_ROOST_READ_SEND_OPS.some(
    (pattern) => pattern.test(trimmed) || pattern.test(stripped)
  )
}

function findForbiddenRoostFallbackRpcs(lines: string[], sessionId?: string): string[] {
  const hits: string[] = []
  for (const record of parseTraceRecords(lines)) {
    const fields = record.fields ?? {}
    const recSession =
      typeof record.session_id === 'string'
        ? record.session_id
        : typeof fields.session_id === 'string'
          ? fields.session_id
          : ''
    if (sessionId && recSession && recSession !== sessionId) continue
    for (const candidate of [record.method, fields.method, fields.op, fields.action]) {
      if (typeof candidate === 'string' && isForbiddenRoostFallbackOp(candidate)) {
        hits.push(candidate)
      }
    }
  }
  return Array.from(new Set(hits)).sort()
}

function collectCompletedMethods(lines: string[]): Set<string> {
  const methods = new Set<string>()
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
    if (method) methods.add(method)
  }
  return methods
}

async function readDaemonTrace(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const contents = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
  return contents.join('').split('\n').filter(Boolean)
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

function buildGenui5648Markdown(): string {
  return [
    'Inline refs: <FileRef path="README.md" line={1} /> <TodayRef date="2027-01-01" /> <Citation index={1} title="RFC 9110" href="https://www.rfc-editor.org/rfc/rfc9110" /> <Kbd keys="⌘+K" />',
    '',
    '```genui',
    "const [range, setRange] = useState({ start: '2027-01-05', end: '2027-01-07', days: 3 })",
    "const [focused, setFocused] = useState('sync')",
    '<Column gap={12}>',
    '  <Carousel title="Evidence Carousel" itemWidth={260} gap={12}>',
    '    <Box variant="outlined">',
    `      <Image src="${SAMPLE_PREVIEW_A}" alt="Snapshot A" aspectRatio="16/10" caption="Inline PNG A" />`,
    '      <Text weight="semibold">Visual Slide One</Text>',
    '      <Row><FileRef path="README.md" line={1} /></Row>',
    '    </Box>',
    '    <Box variant="outlined">',
    `      <Image src="${SAMPLE_PREVIEW_B}" alt="Snapshot B" aspectRatio="16/10" caption="Inline PNG B" />`,
    '      <Text weight="semibold">Visual Slide Two</Text>',
    '      <Row gap={6}><SessionRef id="sess_genui_ref">Audit Session</SessionRef><TodayRef date="2027-01-01" /></Row>',
    '    </Box>',
    '    <Box variant="outlined">',
    `      <Image src="${SAMPLE_PREVIEW_A}" alt="Snapshot C" aspectRatio="16/10" caption="Inline PNG C" />`,
    '      <Text weight="semibold">Visual Slide Three</Text>',
    '    </Box>',
    '    <Box variant="outlined">',
    `      <Image src="${SAMPLE_PREVIEW_B}" alt="Snapshot D" aspectRatio="16/10" caption="Inline PNG D" />`,
    '      <Text weight="semibold">Visual Slide Four</Text>',
    '    </Box>',
    '  </Carousel>',
    '  <Row justify="between" align="center">',
    '    <DateRangePicker',
    '      label="Trip Window"',
    '      start={range.start}',
    '      end={range.end}',
    '      defaultMonth="2027-01"',
    '      presets={[',
    "        { label: '3d Compact', start: '2027-01-05', end: '2027-01-07' },",
    "        { label: 'Full Week', start: '2027-01-04', end: '2027-01-08' }",
    '      ]}',
    '      onChange={setRange}',
    '    />',
    '    <Row gap={8} align="center">',
    '      <Tooltip content="Four reviewers">',
    "        <AvatarGroup max={3} items={[{ name: 'Ada Lovelace' }, { name: 'Grace Hopper' }, { name: 'Ken Thompson' }, { name: 'Linus Torvalds' }]} />",
    '      </Tooltip>',
    '      <Popover label="Notes" title="Buffer Rules" description="UTC+9">',
    '        <Text size="small">Allow 45 min transit.</Text>',
    '      </Popover>',
    '    </Row>',
    '  </Row>',
    '  <ScheduleGrid',
    '    title="Tokyo Summit Schedule"',
    "    subtitle={'Window: ' + range.start + ' -> ' + range.end + ' (' + range.days + 'd)'}",
    '    timeZone="UTC+9"',
    '    startHour={9}',
    '    endHour={16}',
    "    now={{ day: 'tue', time: '10:45' }}",
    '    days={[',
    "      { key: 'tue', label: 'Tue', sublabel: 'Jan 5', today: true },",
    "      { key: 'wed', label: 'Wed', sublabel: 'Jan 6' }",
    '    ]}',
    '    events={[',
    "      { id: 'flight', day: 'tue', title: 'NH960 Arrival', start: '09:30', end: '11:30', location: 'NRT T1', status: 'confirmed' },",
    "      { id: 'sync', day: 'tue', title: 'Partner Lunch', start: '11:00', end: '12:30', location: 'Marunouchi', status: 'proposed' },",
    "      { id: 'keynote', day: 'wed', title: 'Architecture Keynote', start: '10:00', end: '11:30', location: 'Hall A', status: 'confirmed', tone: 'teal' }",
    '    ]}',
    '    selectedId={focused}',
    '    onSelect={(ev) => setFocused(ev.id)}',
    "    caption={'Selected event: ' + focused}",
    '  />',
    '  <SourceCard',
    '    index={1}',
    '    title="RFC 9110: HTTP Semantics"',
    '    href="https://www.rfc-editor.org/rfc/rfc9110"',
    '    source="IETF"',
    '    meta="Std 97"',
    '    badge="Verified"',
    '    tone="success"',
    '    snippet="Defines core HTTP semantics."',
    `    image="${SAMPLE_PREVIEW_A}"`,
    '  />',
    '  <Row gap={8}>',
    "    <Button onClick={() => lody.sendPrompt('Book selected slot')}>Confirm Slot</Button>",
    '  </Row>',
    '</Column>',
    '```'
  ].join('\n')
}

test('main desktop cloud: #5648 GenUI media, carousel, schedule, citations, refs & host state notes over canonical channel + cold restart', async () => {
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
  await writeFile(join(server.projectDir, 'README.md'), '# GenUI E2E Project\n', 'utf8')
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
  const reactErrors: string[] = []
  const unsupportedErrors: string[] = []
  let app: ElectronApplication | undefined
  let page: Page | undefined

  const invoke = async <T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T> => {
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
  }

  const bridge = async <T = unknown>(method: string, ...args: unknown[]): Promise<T> => {
    return page!.evaluate(
      ({ method, args }) =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
          }
        ).__LODY_E2E_BRIDGE__[method](...args),
      { method, args }
    ) as Promise<T>
  }

  const launchDesktop = async (): Promise<Page> => {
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
      const text = msg.text()
      if (
        msg.type() === 'error' &&
        /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
      ) {
        reactErrors.push(text)
      }
      if (/CanonicalClientError:\s*unsupported/i.test(text)) {
        unsupportedErrors.push(text)
      }
      void appendFile(consoleLogPath, `[${msg.type()}] ${text}\n`)
    })

    page = await app.firstWindow({ timeout: 60000 })
    page.on('dialog', (dialog) => {
      const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
      void action.catch(() => undefined)
    })
    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    await expect
      .poll(() => invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
    expect(await invoke('app.getAppServerCutoverSwitch')).toMatchObject({
      enabled: true,
      cloudCanonicalEnabled: true
    })
    return page
  }

  let failed = false
  try {
    await launchDesktop()
    const login = await invoke<{ data?: { user?: { id?: string } } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data?.user?.id).toBe(userId)
    await invoke('auth.setActive', { organizationId: workspaceId })
    await page!.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'true')
    })
    await page!.reload()
    await page!.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await bridge('navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId, runtimeReady: true })

    await expect.poll(() => bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)
    const project = await bridge<{ name: string }>('addLocalProject', server.projectDir)
    await bridge('seedCustomAgent', {
      name: 'Desktop Scripted ACP',
      command: scriptedAcpBin,
      args: ['--event-log', server.acpEventLogPath]
    })
    const pick = page!.getByRole('button', { name: 'Select a project' })
    if (await pick.isVisible().catch(() => false)) {
      await pick.click()
      await page!.getByPlaceholder('Search projects').fill(project.name)
      await page!.getByText(project.name, { exact: true }).first().click({ timeout: 5000 })
    }
    await expect(page!.getByRole('button', { name: project.name, exact: true })).toBeVisible({
      timeout: 15000
    })

    // 1. Submit turn 1 that renders all #5648 GenUI primitives + inline leaf tags.
    const composer = page!.locator(COMPOSER_SELECTOR).first()
    const sendButton = page!.getByTestId('composer-send')
    await expect(composer).toBeEditable({ timeout: 20000 })
    const genuiMarkdown = buildGenui5648Markdown()
    await composer.fill(`[SCRIPTED:REPLY:${genuiMarkdown}] [MARK:genui-${randomUUID()}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    await sendButton.click()

    await expect
      .poll(() => routePath(page!), { timeout: 30000 })
      .toMatch(new RegExp(`^/${workspaceSlug}/sessions/[^/]+$`, 'u'))
    const sessionId = routePath(page!).split('/').at(-1)!
    const viewport = page!.locator('[data-conversation-scroll-engine]')

    const assertGenuiPrimitivesRendered = async (vp: ReturnType<Page['locator']>) => {
      const carousel = vp.getByLabel('Evidence Carousel')
      await expect(carousel).toBeVisible({ timeout: 30000 })
      const imgA = carousel.locator('img[alt="Snapshot A"]').first()
      await expect(imgA).toBeVisible({ timeout: 15000 })
      await expect
        .poll(() => imgA.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
          timeout: 15000
        })
        .toBe(true)
      await expect(carousel.getByText('Visual Slide One', { exact: true })).toBeVisible()
      await expect(carousel.getByText('Visual Slide Two', { exact: true })).toBeVisible()
      const schedule = vp.getByLabel('Tokyo Summit Schedule')
      await expect(schedule).toBeVisible()
      await expect(schedule.getByText('NH960 Arrival', { exact: true })).toBeVisible()
      await expect(schedule.getByText('Partner Lunch', { exact: true })).toBeVisible()
      await expect(schedule.getByText('Architecture Keynote', { exact: true })).toBeVisible()
      await expect(vp.getByText('RFC 9110: HTTP Semantics', { exact: true })).toBeVisible()
      await expect(vp.getByText('rfc-editor.org', { exact: true }).first()).toBeVisible()
      await expect(vp.locator('[data-genui-file-ref="README.md:1"]').first()).toBeVisible()
      await expect(vp.locator('[data-genui-session-ref="sess_genui_ref"]').first()).toBeVisible()
      await expect(vp.locator('[data-genui-today-ref="2027-01-01"]').first()).toBeVisible()
      await expect(vp.getByText('⌘', { exact: true }).first()).toBeVisible()
      await expect(vp.getByRole('button', { name: 'Confirm Slot', exact: true })).toBeVisible()
    }

    await assertGenuiPrimitivesRendered(viewport)
    await expect(page!.getByTestId('composer-stop')).toHaveCount(0, { timeout: 20000 })
    await expect(page!.getByText('Synthetic Session Title').first()).toBeVisible({ timeout: 20000 })

    // Re-open the settled Roost session directly via canonical view/watch + view/read before
    // driving transient popover/scroll interactions (avoids mid-creation meta settlement).
    await page!.reload()
    await page!.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await bridge('navigate', `/${workspaceSlug}/sessions/${sessionId}`)
    await expect(page!.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
      timeout: 30000
    })
    await assertGenuiPrimitivesRendered(viewport)

    // 2. Interact with Carousel, DateRangePicker preset, and ScheduleGrid event selection.
    await page!.emulateMedia({ reducedMotion: 'reduce' })
    const carousel = viewport.getByLabel('Evidence Carousel')
    const nextSlide = carousel.getByRole('button', { name: 'Next item' })
    await expect(nextSlide).toBeEnabled({ timeout: 10000 })
    await nextSlide.click()
    await expect(carousel.getByRole('button', { name: 'Previous item' })).toBeEnabled({
      timeout: 10000
    })
    const rangeTrigger = viewport.getByRole('button', { name: /Trip Window:/ })
    await rangeTrigger.scrollIntoViewIfNeeded()
    await rangeTrigger.click()
    await expect(rangeTrigger).toHaveAttribute('aria-expanded', 'true', { timeout: 5000 })
    await page!.getByRole('button', { name: 'Full Week', exact: true }).click({ timeout: 10000 })
    await expect(
      viewport.getByText('Window: 2027-01-04 -> 2027-01-08 (5d)', { exact: true })
    ).toBeVisible({ timeout: 10000 })

    await viewport
      .getByLabel('Tokyo Summit Schedule')
      .getByRole('button', { name: /Architecture Keynote/ })
      .click()
    await expect(viewport.getByText('Selected event: keynote', { exact: true })).toBeVisible({
      timeout: 10000
    })

    // 3. Click GenUI action button (lody.sendPrompt) -> verifies canonical input/submit carries
    //    host-generated GenUI state to ACP in `prompt` WITHOUT leaking it into the user bubble.
    await viewport.getByRole('button', { name: 'Confirm Slot', exact: true }).click()

    await expect(viewport.getByText('Book selected slot', { exact: true }).first()).toBeVisible({
      timeout: 20000
    })
    // scripted-acp echoes the last line of the received execution prompt, which must include the
    // host-generated interactive UI state snapshot (focused: "keynote" and range end "2027-01-08").
    await expect(viewport.getByText(/"focused":"keynote"/).first()).toBeVisible({ timeout: 30000 })
    await expect(viewport.getByText(/"end":"2027-01-08"/).first()).toBeVisible({ timeout: 10000 })
    // The user bubble itself must NEVER display the host-generated GenUI state header.
    await expect(viewport.getByText('Lody interactive UI state')).toHaveCount(0)

    // 4. Exercise <FileRef> and <TodayRef> chips without unsupported errors.
    await carousel.locator('[data-genui-file-ref="README.md:1"]').first().click()
    await carousel.locator('[data-genui-today-ref="2027-01-01"]').first().click()
    await expect.poll(() => routePath(page!), { timeout: 15000 }).toBe(`/${workspaceSlug}/today`)

    // Navigate back to the session before cold restart.
    await bridge('navigate', `/${workspaceSlug}/sessions/${sessionId}`)
    await expect(page!.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
      timeout: 30000
    })

    // 5. Cold restart Desktop and confirm GenUI primitives + clean user bubble + agent echo persist.
    await closeDesktopApp(app!)
    app = undefined
    page = undefined

    await launchDesktop()
    await page!.waitForFunction(
      () =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
          }
        ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
      undefined,
      { timeout: 45000 }
    )
    await bridge('navigate', `/${workspaceSlug}/sessions/${sessionId}`)
    await expect(page!.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
      timeout: 30000
    })

    const restartedViewport = page!.locator('[data-conversation-scroll-engine]')
    await assertGenuiPrimitivesRendered(restartedViewport)
    await expect(
      restartedViewport.getByText('Book selected slot', { exact: true }).first()
    ).toBeVisible({
      timeout: 15000
    })
    await expect(restartedViewport.getByText(/"focused":"keynote"/).first()).toBeVisible({
      timeout: 15000
    })
    await expect(restartedViewport.getByText('Lody interactive UI state')).toHaveCount(0)

    // 6. Verify canonical RPC usage and 0 forbidden legacy Roost/next* fallbacks.
    const traceLines = await readDaemonTrace(dataDir)
    const completed = collectCompletedMethods(traceLines)
    expect(completed.has('workspace/attach')).toBe(true)
    expect(completed.has('view/watch')).toBe(true)
    expect(completed.has('view/read')).toBe(true)
    expect(completed.has('input/submit')).toBe(true)
    expect(findForbiddenRoostFallbackRpcs(traceLines, sessionId)).toEqual([])
    expect(pageErrors).toEqual([])
    expect(reactErrors).toEqual([])
    expect(unsupportedErrors).toEqual([])
  } catch (error) {
    failed = true
    for (const [index, win] of (app?.windows() ?? []).entries()) {
      const shotPath = test.info().outputPath(`genui-failure-${index}.png`)
      await win
        .screenshot({ path: shotPath, timeout: 5000 })
        .then(() =>
          test
            .info()
            .attach(`genui-failure-${index}.png`, { path: shotPath, contentType: 'image/png' })
        )
        .catch(() => undefined)
    }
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
      await closeDesktopApp(app).catch((closeError) => {
        if (!failed) throw closeError
      })
      app = undefined
    }
    try {
      await box.close()
    } catch (closeError) {
      if (!failed) throw closeError
    }
    if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    } else if (failed) {
      console.log('[main-desktop-cloud-genui] preserved temp root:', tmpRoot)
    }
  }
})
