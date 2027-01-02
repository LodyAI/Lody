import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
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

const SEED = process.env.LODY_ACCEPTANCE_SEED?.trim() || 'lody-in-session-search-10k-v1'
const derivedHex = (label: string, len = 8) =>
  createHash('sha256').update(`${SEED}\0${label}`).digest('hex').slice(0, len)

const TRIALS = Math.max(1, Number(process.env.LODY_SEARCH_TRIALS ?? 5))
const PER_TRIAL_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.LODY_SEARCH_TRIAL_TIMEOUT_MS ?? 15000)
)
const ASSERT_UNDER_MS = Number(process.env.LODY_SEARCH_ASSERT_MS ?? 0)
const RUN_PARITY = process.env.LODY_SEARCH_RUN_PARITY === '1' || ASSERT_UNDER_MS > 0
const RUN_GLOBAL_BENCH = process.env.LODY_SEARCH_BENCH_GLOBAL === '1'

const RUST_LOG_FILTER =
  'warn,lody_app_server::router_dispatch=debug,lody_app_server::next=debug,lody_client::desktop_workspace=debug'

async function closeDesktopApp(app: ElectronApplication, quitTimeoutMs = 20000): Promise<void> {
  const child = app.process()
  const timer = setTimeout(() => child.kill('SIGKILL'), quitTimeoutMs)
  try {
    await app.close()
  } finally {
    clearTimeout(timer)
  }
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

async function readDaemonHistory(socketPath: string, token: string, payloadObj: object) {
  const payload = JSON.stringify(payloadObj)
  return new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        socketPath,
        path: '/session-control',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          'x-lody-local-token': token,
          'x-lody-local-control': '1'
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        )
      }
    )
    req.on('error', rejectReq)
    req.end(payload)
  })
}

test.setTimeout(360000)

test('10k-message roost session: in-session search (Find in session) latency, parity, highlight, and scroll back to latest', async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox, readDaemonInfo } =
    await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')
  const { Flock } = await import('../../cli-rs/parity-e2e/harness.mts')
  const { streamsSnapshotCodec } =
    await import('../../../packages/shared/src/streams-snapshot-codec.ts')
  const streamsFlock = await import('../../cli/node_modules/@loro-dev/streams-crdt/dist/flock.js')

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
    workspaceId,
    workspaceSlug,
    machineId: remoteMachineId,
    localProjectId,
    agentConfigId,
    agentType,
    testAccount: { email, password, userId }
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
  box.own(server.close)
  const tmpRoot = box.root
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
    if (request.socket.localPort !== Number(new URL(server.readyInfo.convexUrl).port)) return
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
  let app: ElectronApplication | undefined
  let page: Page | undefined
  const launch = async (): Promise<Page> => {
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
      LODY_E2E_SELFHOST_URL: server.readyInfo.convexUrl,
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
    app.context().on('weberror', (err) => pageErrors.push(err.error().message))
    app.context().on('console', (msg) => {
      void appendFile(consoleLogPath, `[${msg.type()}] ${msg.text()}\n`)
    })
    page = await app.firstWindow({ timeout: 60000 })
    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    await expect
      .poll(
        () =>
          page!.evaluate(() =>
            (
              window as unknown as {
                ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> }
              }
            ).ipc.invoke('app.getAppServerBridgeStatus')
          ),
        { timeout: 30000 }
      )
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
    return page
  }

  const invoke = async <T = unknown>(c: string, ...args: unknown[]): Promise<T> =>
    page!.evaluate(
      ({ c, args }) =>
        (
          window as unknown as { ipc: { invoke: (c: string, ...a: unknown[]) => Promise<unknown> } }
        ).ipc.invoke(c, ...args),
      { c, args }
    ) as Promise<T>

  const bridge = async <T = unknown>(m: string, ...args: unknown[]): Promise<T> =>
    page!.evaluate(
      ({ m, args }) =>
        (
          window as unknown as {
            __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
          }
        ).__LODY_E2E_BRIDGE__[m](...args),
      { m, args }
    ) as Promise<T>

  const daemonInfo = await readDaemonInfo(server.dataDir)
  const copyHistory = async (sessionId: string, history: Array<Record<string, unknown>>) => {
    const raw = await readDaemonHistory(daemonInfo.controlSocketPath, daemonInfo.token, {
      type: 'session/history-write',
      machineId: remoteMachineId,
      workspaceId,
      sessionId,
      operation: 'copy_history',
      payload: { history }
    })
    const lines = raw.body.trim().split('\n').filter(Boolean)
    const last =
      lines.length > 0
        ? (JSON.parse(lines.at(-1)!) as {
            success?: boolean
            responses?: Array<{ success?: boolean }>
          })
        : null
    const ok = last?.success === true || last?.responses?.at(-1)?.success === true
    if (raw.status !== 200 || !ok) {
      throw new Error(`copy_history failed (${sessionId}): ${raw.status} ${raw.body.slice(0, 600)}`)
    }
  }

  const streamAuth = async () => 'parity-cloud-streams-token'
  const metaStreamUrl = `${server.riverrunOrigin}/ds/lody/${encodeURIComponent(`${workspaceId}:meta`)}`
  const writeMeta = async (sessions: Array<{ id: string; meta: Record<string, unknown> }>) => {
    const ensure = await fetch(metaStreamUrl, {
      method: 'PUT',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: `Bearer ${await streamAuth()}`
      }
    })
    if (![200, 201, 409].includes(ensure.status))
      throw new Error(`PUT meta failed ${ensure.status}`)
    await ensure.arrayBuffer()
    const flock = new Flock(`in-search-seed-${derivedHex('flock')}`)
    const crdt = new streamsFlock.StreamsCrdt({
      streamUrl: metaStreamUrl,
      adapter: streamsFlock.createFlockAdapter(flock),
      snapshotCodec: streamsSnapshotCodec,
      auth: streamAuth
    })
    await crdt.join()
    for (const s of sessions) {
      const room = `session-${s.id}`
      flock.set(['e', room], true)
      for (const [k, v] of Object.entries(s.meta)) {
        flock.set(['m', room, k], v)
      }
    }
    const res = await crdt.sync()
    if (!res.ok) throw new Error(`meta sync failed: ${JSON.stringify(res)}`)
    await crdt.close?.()
    flock.free?.()
  }

  const primaryProject = {
    kind: 'local',
    localProjectId,
    name: basename(server.projectDir),
    rootPath: server.projectDir
  }

  const searchSessionId = `s10k-${derivedHex('sid')}`
  const earlyNeedle = `EARLYNEEDLE_${derivedHex('needle', 10)}`
  const cjkNeedle = `中文定位锚点_${derivedHex('cjk', 4)}`
  const multiNeedle = `MULTI_HIT_${derivedHex('multi', 6)}`

  try {
    const p = await launch()
    await invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await invoke('auth.setActive', { organizationId: workspaceId })
    await p.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'true')
    })
    await p.reload()
    await waitForRuntimeReady(p)
    await bridge('navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId, runtimeReady: true })

    const nowMs = Date.UTC(2026, 11, 10, 0, 0, 0)
    await writeMeta([
      {
        id: searchSessionId,
        meta: {
          id: searchSessionId,
          machineId: remoteMachineId,
          userId,
          cliType: 'custom',
          agentType,
          agentConfigId,
          title: 'In-Session Search 10k',
          titleSource: 'user',
          isArchived: false,
          isPinned: false,
          createdAt: new Date(nowMs).toISOString(),
          updatedAt: new Date(nowMs + 10_000_000).toISOString(),
          lastMessageAt: nowMs + 10_000_000,
          lastActivityAt: nowMs + 10_000_000,
          lastReadAt: nowMs + 10_000_000,
          status: { type: 'idle' },
          historyBackend: 'roost',
          latestUserMsgId: 's10k-msg-09998',
          lastHandledUserMsgId: 's10k-msg-09998',
          project: primaryProject
        }
      }
    ])

    const total = 10000
    const batchSize = 500
    for (let start = 0; start < total; start += batchSize) {
      const batch: Array<Record<string, unknown>> = []
      const count = Math.min(batchSize, total - start)
      for (let off = 0; off < count; off += 1) {
        const i = start + off
        const pad = String(i).padStart(5, '0')
        const id = `s10k-msg-${pad}`
        const ts = new Date(nowMs + i * 1000).toISOString()
        if (i % 2 === 0) {
          let text = `Search10k user turn #${pad}`
          if (i === 4) {
            text = `Earliest match #${pad} ${earlyNeedle} ${cjkNeedle} ${multiNeedle}`
          } else if (i === 5000) {
            text = `Middle match #${pad} ${multiNeedle}`
          } else if (i === 9996) {
            text = `Latest match #${pad} ${multiNeedle}`
          }
          batch.push({
            id,
            role: 'user',
            userId,
            timestamp: ts,
            status: 'handled',
            finished: true,
            items: [{ type: 'text', text }]
          })
        } else {
          batch.push({
            id,
            role: 'assistant',
            userTurnId: `s10k-msg-${String(i - 1).padStart(5, '0')}`,
            timestamp: ts,
            status: 'handled',
            finished: true,
            items: [{ type: 'text', text: `Search10k assistant reply #${pad}` }]
          })
        }
      }
      await copyHistory(searchSessionId, batch)
    }

    // Open session once and verify unindexed Find in session shows "Searching…" rather than "0 / 0".
    const viewport = p.locator('[data-conversation-scroll-engine]:visible').first()
    await bridge('navigate', `/${workspaceSlug}/sessions/${searchSessionId}`)
    await expect(viewport.getByText('Search10k assistant reply #09999').first()).toBeVisible({
      timeout: 30000
    })

    if (ASSERT_UNDER_MS > 0) {
      await p.keyboard.press('Control+f')
      const probeInput = p
        .locator('input[aria-label="Find in session"], input[placeholder="Find in session"]')
        .first()
      await expect(probeInput).toBeVisible({ timeout: 10000 })
      await probeInput.fill(earlyNeedle)
      const searchBar = p.locator('[role="search"]').first()
      await expect(searchBar).toBeVisible({ timeout: 5000 })
      const initialLabel = (await searchBar.innerText()).replace(/\s+/g, ' ').trim()
      // While the index has not been built yet, the bar must show Searching… (never 0 / 0 / No results).
      if (!initialLabel.includes('1 / 1')) {
        expect(initialLabel).toMatch(/searching/i)
        expect(initialLabel).not.toContain('0 / 0')
      }
      await p.keyboard.press('Escape')
    }

    // Trigger background Roost search indexing by running one Ctrl+K query and waiting for hit.
    await bridge('navigate', `/${workspaceSlug}/chat`)
    await p.keyboard.press('Control+k')
    const paletteInput = p.locator('[role="dialog"] input, input[placeholder*="Search"]').first()
    await expect(paletteInput).toBeVisible({ timeout: 10000 })
    await paletteInput.fill(earlyNeedle)
    await expect(p.getByTestId(`conversation-search-group-${searchSessionId}`)).toBeVisible({
      timeout: 60000
    })
    await p.keyboard.press('Escape')

    const inSessionResults: Array<{
      trial: number
      foundMs: number | null
      highlighted: boolean
      countLabel: string
      canReturnToTail: boolean
    }> = []
    const ensureAtTail = async () => {
      await expect(viewport).toBeVisible({ timeout: 30000 })
      const tailMsg = viewport.getByText('Search10k assistant reply #09999').first()
      for (let step = 0; step < 6; step += 1) {
        if (await tailMsg.isVisible().catch(() => false)) return
        const scrollDownBtn = p
          .locator('button[aria-label*="bottom" i], button[aria-label*="latest" i]')
          .first()
        if (await scrollDownBtn.isVisible().catch(() => false)) {
          await scrollDownBtn.click().catch(() => undefined)
        } else {
          await viewport.evaluate((el) => {
            el.scrollTop = el.scrollHeight
          })
        }
        await tailMsg.waitFor({ state: 'visible', timeout: 5000 }).catch(() => undefined)
      }
      await expect(tailMsg).toBeVisible({ timeout: 10000 })
    }

    for (let trial = 1; trial <= TRIALS; trial += 1) {
      await bridge('navigate', `/${workspaceSlug}/chat`)
      await bridge('navigate', `/${workspaceSlug}/sessions/${searchSessionId}`)
      await ensureAtTail()

      const t0 = performance.now()
      await p.keyboard.press('Control+f')
      const searchInput = p
        .locator('input[aria-label="Find in session"], input[placeholder="Find in session"]')
        .first()
      await expect(searchInput).toBeVisible({ timeout: 10000 })
      await searchInput.fill(earlyNeedle.toLowerCase())
      await expect(p.locator('[role="search"]').first()).toContainText('1 / 1', { timeout: 20000 })
      const countMs = Math.round(performance.now() - t0)
      console.log('[IN_SEARCH_COUNT]', JSON.stringify({ trial, countMs }))

      let foundMs: number | null = null
      let highlighted = false
      let countLabel = ''
      let canReturnToTail = false
      try {
        await expect(viewport.getByText(earlyNeedle, { exact: false }).first()).toBeVisible({
          timeout: PER_TRIAL_TIMEOUT_MS
        })
        foundMs = Math.round(performance.now() - t0)
        highlighted =
          (await p
            .locator('mark[data-search-result-id], mark[data-session-search-mark="true"]')
            .count()) > 0
        countLabel = await p
          .locator('[role="search"]')
          .first()
          .innerText()
          .catch(() => '')
        // Scroll back down to the latest message (#09999) so we prove downward paging works
        // and the next trial opens cleanly at the tail.
        await ensureAtTail()
        canReturnToTail = true
      } catch (err) {
        countLabel = await p
          .locator('[role="search"]')
          .first()
          .innerText()
          .catch(() => '<no-search-bar>')
        console.log(
          `[IN_SEARCH_DEBUG ${trial}]`,
          JSON.stringify({
            elapsedMs: Math.round(performance.now() - t0),
            countLabel: countLabel.replace(/\s+/g, ' ').trim(),
            viewportHead: (await viewport.innerText().catch(() => '')).slice(0, 200),
            err: err instanceof Error ? err.message.split('\n')[0] : String(err)
          })
        )
      }
      inSessionResults.push({ trial, foundMs, highlighted, countLabel, canReturnToTail })
      console.log(
        `[IN_SEARCH_TRIAL ${trial}/${TRIALS}]`,
        JSON.stringify({
          foundMs,
          highlighted,
          countLabel: countLabel.replace(/\s+/g, ' ').trim(),
          canReturnToTail
        })
      )
      await p.keyboard.press('Escape')
      await p.keyboard.press('Escape')
    }

    if (RUN_GLOBAL_BENCH) {
      for (let trial = 1; trial <= TRIALS; trial += 1) {
        await bridge('navigate', `/${workspaceSlug}/chat`)
        await p.keyboard.press('Control+k')
        const pal = p.locator('[role="dialog"] input, input[placeholder*="Search"]').first()
        await expect(pal).toBeVisible({ timeout: 10000 })
        await pal.fill(earlyNeedle)
        const group = p.getByTestId(`conversation-search-group-${searchSessionId}`)
        await expect(group).toBeVisible({ timeout: 30000 })
        const t0 = performance.now()
        await group.locator('[cmdk-item]').first().click()
        await expect(viewport.getByText(earlyNeedle, { exact: false }).first()).toBeVisible({
          timeout: 30000
        })
        const jumpMs = Math.round(performance.now() - t0)
        console.log(`[GLOBAL_JUMP_TRIAL ${trial}/${TRIALS}]`, JSON.stringify({ jumpMs }))
      }
    }

    console.log('[IN_SEARCH_SUMMARY]', JSON.stringify({ inSessionResults, pageErrors }))
    if (RUN_PARITY) {
      const parityTimeout = ASSERT_UNDER_MS > 0 ? ASSERT_UNDER_MS : 10000
      // Parity checks: Chinese substring + multi-hit exact count & chronological order (oldest -> newest).
      await bridge('navigate', `/${workspaceSlug}/chat`)
      await bridge('navigate', `/${workspaceSlug}/sessions/${searchSessionId}`)
      await ensureAtTail()
      await p.keyboard.press('Control+f')
      const searchInput = p
        .locator('input[aria-label="Find in session"], input[placeholder="Find in session"]')
        .first()
      await expect(searchInput).toBeVisible({ timeout: 10000 })
      await searchInput.fill(cjkNeedle)
      await expect(viewport.getByText(cjkNeedle, { exact: false }).first()).toBeVisible({
        timeout: parityTimeout
      })
      expect(
        await p
          .locator('mark[data-search-result-id], mark[data-session-search-mark="true"]')
          .count()
      ).toBeGreaterThan(0)
      expect(await p.locator('[role="search"]').first().innerText()).toContain('1 / 1')

      // Multi-hit chronological order: 1 / 3 is #00004, Next -> 2 / 3 is #05000, Next -> 3 / 3 is #09996.
      await searchInput.fill(multiNeedle)
      await expect(p.locator('[role="search"]').first()).toContainText('1 / 3', {
        timeout: parityTimeout
      })
      await expect(
        viewport.getByText('Earliest match #00004', { exact: false }).first()
      ).toBeVisible({
        timeout: parityTimeout
      })
      await searchInput.press('Enter')
      await expect(p.locator('[role="search"]').first()).toContainText('2 / 3', { timeout: 5000 })
      await expect(viewport.getByText('Middle match #05000', { exact: false }).first()).toBeVisible(
        {
          timeout: parityTimeout
        }
      )
      await searchInput.press('Enter')
      await expect(p.locator('[role="search"]').first()).toContainText('3 / 3', { timeout: 5000 })
      await expect(viewport.getByText('Latest match #09996', { exact: false }).first()).toBeVisible(
        {
          timeout: parityTimeout
        }
      )
      // Previous returns to #05000.
      await searchInput.press('Shift+Enter')
      await expect(p.locator('[role="search"]').first()).toContainText('2 / 3', { timeout: 5000 })
      expect(pageErrors).toEqual([])
    }
    if (ASSERT_UNDER_MS > 0) {
      for (const r of inSessionResults) {
        expect(r.foundMs).not.toBeNull()
        expect(r.foundMs!).toBeLessThan(ASSERT_UNDER_MS)
        expect(r.highlighted).toBe(true)
      }
    }
  } finally {
    if (app) await closeDesktopApp(app).catch(() => undefined)
    await box.close().catch(() => undefined)
  }
})
