import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { appendFile, chmod, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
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
const MANAGED_SECRET = 'ghs_managed_e2e_desktop_secret_v1'
const PRIVATE_REPO = 'acme/private-e2e'
const BRANCH = 'feat/priv-e2e'
const RUST_LOG_FILTER =
  'warn,lody_runtime::pr_poller_runner=debug,lody_runtime::pr_github_credentials=debug,lody_runtime::pr_branch_discovery=debug,lody_app_server::router_dispatch=debug'

test.setTimeout(240000)

interface RecordedGithubRequest {
  method: string
  path: string
  authorization: string | null
  ts: number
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

async function readHttpBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function startMockGithubServer(): Promise<{
  origin: string
  requests: RecordedGithubRequest[]
  close: () => Promise<void>
}> {
  const requests: RecordedGithubRequest[] = []
  let lastBranch = BRANCH
  const server = http.createServer(async (req, res) => {
    const method = req.method ?? 'GET'
    const reqUrl = req.url ?? '/'
    const authorization =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : null
    const body = await readHttpBody(req)
    requests.push({ method, path: reqUrl, authorization, ts: Date.now() })

    res.setHeader('content-type', 'application/json')
    if (authorization !== `Bearer ${MANAGED_SECRET}`) {
      res.writeHead(401)
      res.end(JSON.stringify({ message: 'Bad credentials' }))
      return
    }

    if (method === 'POST' && reqUrl === '/graphql') {
      try {
        const parsed = JSON.parse(body) as { variables?: { b0?: string } }
        if (typeof parsed.variables?.b0 === 'string' && parsed.variables.b0.trim()) {
          lastBranch = parsed.variables.b0.trim()
        }
      } catch {}
      const prNode = {
        number: 101,
        url: `https://github.com/${PRIVATE_REPO}/pull/101`,
        state: 'OPEN',
        isDraft: false,
        updatedAt: '2027-01-02T01:00:00Z',
        headRefName: lastBranch,
        headRefOid: 'sha_priv_fail_101',
        headRepository: { nameWithOwner: PRIVATE_REPO },
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        isMergeQueueEnabled: false,
        isInMergeQueue: false,
        mergeQueueEntry: null,
        commits: {
          nodes: [
            {
              commit: { statusCheckRollup: { state: 'FAILURE' } }
            }
          ]
        },
        timelineItems: { nodes: [] }
      }
      if (body.includes('PrPollSingle')) {
        res.writeHead(200)
        res.end(JSON.stringify({ data: { repository: { pullRequest: prNode } } }))
        return
      }
      res.writeHead(200)
      res.end(
        JSON.stringify({
          data: {
            repository: {
              d0o: { nodes: [prNode] },
              d0t: { nodes: [] }
            }
          }
        })
      )
      return
    }

    if (method === 'GET' && reqUrl.startsWith(`/repos/${PRIVATE_REPO}/actions/runs`)) {
      res.writeHead(200)
      res.end(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 9101,
              name: 'Private CI',
              status: 'completed',
              conclusion: 'failure',
              head_sha: 'sha_priv_fail_101',
              html_url: `https://github.com/${PRIVATE_REPO}/actions/runs/9101`,
              run_attempt: 1,
              updated_at: '2027-01-02T01:00:05Z',
              repository: { full_name: PRIVATE_REPO },
              head_repository: { full_name: PRIVATE_REPO },
              head_branch: lastBranch,
              pull_requests: [{ number: 101 }]
            }
          ]
        })
      )
      return
    }

    res.writeHead(404)
    res.end(JSON.stringify({ message: 'not found' }))
  })

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Mock GitHub server failed to bind')
  }
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose()))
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

test('managed GitHub credential: private repo PR status & CI render without local gh/tokens, and stop sending credentials after sign-out', async () => {
  await import('../scripts/node-test-ts-resolve.mjs')
  const { startMobileSelfhostServer } =
    await import('../../cli-rs/parity-e2e/mobile-selfhost-server.mts')
  const { createIsolatedE2eeSandbox } = await import('../../cli-rs/parity-e2e/e2ee-e2e-lib.mts')

  const mockGithub = await startMockGithubServer()
  const tokenRequests: Record<string, unknown>[] = []
  const associatedPrs: Record<string, unknown>[] = []
  let signedOut = false

  const server = await startMobileSelfhostServer({
    port: 0,
    httpOnly: true,
    publicUrl: '',
    startDaemon: false,
    seedE2ee: false,
    githubOperationAccessToken: (args) => {
      tokenRequests.push(args)
      if (signedOut) {
        return { success: false, code: 'unauthorized', error: 'signed out' }
      }
      return {
        success: true,
        token: MANAGED_SECRET,
        expiresAt: '2099-01-01T00:00:00.000Z',
        tokenSource: 'app',
        rateLimitScope: 'github:installation:desktop-e2e'
      }
    },
    onGithubAssociatePullRequest: (args) => {
      associatedPrs.push(args)
    }
  })

  const {
    convexUrl: url,
    workspaceId,
    workspaceSlug,
    testAccount: { email, password }
  } = server.readyInfo

  const box = createIsolatedE2eeSandbox()
  box.own(server.close)
  box.own(mockGithub.close)
  const tmpRoot = box.root
  const dataDir = box.dataDir
  const homeDir = join(tmpRoot, 'home')
  const profileDir = join(tmpRoot, 'profile')
  const xdgStateDir = join(tmpRoot, 'xdg-state')
  const fakeBinDir = join(tmpRoot, 'fake-bin')
  const emptyGhConfigDir = join(tmpRoot, 'empty-gh-config')
  const privateRepoDir = join(tmpRoot, 'private-repo')
  const consoleLogPath = join(tmpRoot, 'console.log')
  await Promise.all([
    mkdir(homeDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(xdgStateDir, { recursive: true }),
    mkdir(fakeBinDir, { recursive: true }),
    mkdir(emptyGhConfigDir, { recursive: true }),
    mkdir(privateRepoDir, { recursive: true })
  ])
  await writeFile(
    join(profileDir, 'onboarding-state.json'),
    JSON.stringify({ completed: true }, null, 2),
    'utf8'
  )

  // Ensure local `gh` fails so only managed cloud tokens can succeed.
  const fakeGh = join(fakeBinDir, 'gh')
  await writeFile(fakeGh, '#!/bin/sh\necho "no local gh auth" >&2\nexit 1\n', 'utf8')
  await chmod(fakeGh, 0o755)

  // Initialize a real git repo pointing at acme/private-e2e on feat/priv-e2e.
  execFileSync('git', ['init', '-b', BRANCH], { cwd: privateRepoDir })
  execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: privateRepoDir })
  execFileSync('git', ['config', 'user.name', 'E2E Tester'], { cwd: privateRepoDir })
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${PRIVATE_REPO}.git`], {
    cwd: privateRepoDir
  })
  await writeFile(join(privateRepoDir, 'README.md'), '# Private E2E repo\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: privateRepoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: privateRepoDir })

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

  let app: ElectronApplication | undefined
  let page: Page | undefined
  let failed = false
  try {
    const localHostPort = await getFreePort()
    const env = box.env({
      HOME: homeDir,
      XDG_STATE_HOME: xdgStateDir,
      PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
      GH_CONFIG_DIR: emptyGhConfigDir,
      LODY_PLATFORM: 'cloud',
      LODY_DESKTOP_APP_SERVER: '1',
      LODY_CLI_RUNTIME: 'rust-strict',
      LODY_E2E: '1',
      LODY_E2E_SHOW_WINDOW: '1',
      LODY_E2E_LOCAL_CLI_HOST_PORT: String(localHostPort),
      LODY_E2E_SELFHOST_URL: url,
      LODY_E2E_GITHUB_API_URL: mockGithub.origin,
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
    delete env.GITHUB_TOKEN
    delete env.GH_TOKEN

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
    app.context().on('console', (msg) => {
      void appendFile(consoleLogPath, `[gh-pr][${msg.type()}] ${msg.text()}\n`)
    })

    page = await app.firstWindow({ timeout: 60000 })
    const invoke = async <T = unknown>(ipcChannel: string, ...args: unknown[]): Promise<T> => {
      await page!.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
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
    const bridge = async <T = unknown>(method: string, ...args: unknown[]): Promise<T> =>
      page!.evaluate(
        ({ method, args }) =>
          (
            window as unknown as {
              __LODY_E2E_BRIDGE__: Record<string, (...a: unknown[]) => unknown>
            }
          ).__LODY_E2E_BRIDGE__[method](...args),
        { method, args }
      ) as Promise<T>

    await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    await expect
      .poll(() => invoke('app.getAppServerBridgeStatus'), { timeout: 30000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    await invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await invoke('auth.setActive', { organizationId: workspaceId })
    await page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      localStorage.setItem('lody-developer-mode-enabled', 'true')
      localStorage.setItem('lody-roost-history-enabled', 'true')
    })
    await page.reload()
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
    await bridge('navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => bridge('getState'), { timeout: 45000 })
      .toMatchObject({ workspaceId, runtimeReady: true })
    await expect.poll(() => bridge('isAgentStoreReady'), { timeout: 25000 }).toBe(true)

    const project = await bridge<{ name: string }>('addLocalProject', privateRepoDir)
    await bridge('seedCustomAgent', {
      name: 'Desktop Scripted ACP',
      command: scriptedAcpBin,
      args: ['--behave', 'next-options', '--event-log', server.acpEventLogPath]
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

    // Enable worktree mode so the new session gets a git branchName for PR discovery.
    const worktreeCheckbox = page
      .getByRole('checkbox', { name: /worktree/i })
      .or(page.getByText(/^Worktree$/i))
      .first()
    await expect(worktreeCheckbox).toBeVisible({ timeout: 10000 })
    await worktreeCheckbox.click()

    const marker = `gh-pr-${randomUUID().slice(0, 6)}`
    await page.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${marker}]`)
    await expect(page.getByTestId('composer-send').first()).toBeEnabled({ timeout: 20000 })
    await page.getByTestId('composer-send').first().click()
    await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/([^/?]+)`), { timeout: 30000 })
    await expect(
      page.locator('[data-conversation-scroll-engine]').getByText(`Echo: [MARK:${marker}]`, {
        exact: false
      })
    ).toBeVisible({ timeout: 30000 })

    // Verify managed token was requested for acme/private-e2e and used against mock GitHub.
    await expect
      .poll(
        () =>
          tokenRequests.some(
            (r) => String(r.repoFullName ?? '').toLowerCase() === PRIVATE_REPO.toLowerCase()
          ),
        { timeout: 45000, intervals: [500, 1000] }
      )
      .toBe(true)
    await expect
      .poll(
        () =>
          mockGithub.requests.some(
            (r) => r.authorization === `Bearer ${MANAGED_SECRET}` && r.path === '/graphql'
          ),
        { timeout: 45000, intervals: [500, 1000] }
      )
      .toBe(true)
    await expect
      .poll(
        () =>
          mockGithub.requests.some(
            (r) =>
              r.authorization === `Bearer ${MANAGED_SECRET}` &&
              r.path.startsWith(`/repos/${PRIVATE_REPO}/actions/runs`)
          ),
        { timeout: 45000, intervals: [500, 1000] }
      )
      .toBe(true)

    // Verify the desktop UI renders PR #101 and failing CI status (`Fix CI Errors`).
    await expect(page.getByText('#101', { exact: false }).first()).toBeVisible({ timeout: 45000 })
    await expect(page.getByRole('button', { name: /fix ci errors/i }).first()).toBeVisible({
      timeout: 45000
    })

    // Sign out and confirm no subsequent GitHub requests carry the managed credential.
    signedOut = true
    await invoke('auth.signOut')
    const authedAtSignOut = mockGithub.requests.filter(
      (r) => r.authorization === `Bearer ${MANAGED_SECRET}`
    ).length
    const tokenReqsAtSignOut = tokenRequests.length
    expect(authedAtSignOut).toBeGreaterThan(0)

    await page.waitForTimeout(15000)

    const authedAfterSignOut = mockGithub.requests.filter(
      (r) => r.authorization === `Bearer ${MANAGED_SECRET}`
    ).length
    expect(authedAfterSignOut).toBe(authedAtSignOut)
    expect(tokenRequests.length).toBe(tokenReqsAtSignOut)

    // Ensure secret never leaked to data dir logs.
    if (existsSync(consoleLogPath)) {
      const consoleRaw = await readFile(consoleLogPath, 'utf8')
      expect(consoleRaw).not.toContain(MANAGED_SECRET)
    }
  } catch (err) {
    failed = true
    if (page) {
      await page
        .screenshot({ path: test.info().outputPath('failure-gh-pr.png'), timeout: 5000 })
        .catch(() => undefined)
    }
    if (existsSync(join(dataDir, 'logs'))) {
      await cp(join(dataDir, 'logs'), test.info().outputPath('logs'), {
        recursive: true
      }).catch(() => undefined)
    }
    if (existsSync(consoleLogPath)) {
      await cp(consoleLogPath, test.info().outputPath('console.log')).catch(() => undefined)
    }
    console.log(
      '[gh-pr] diag:',
      JSON.stringify({
        tokenRequestsCount: tokenRequests.length,
        associatedPrsCount: associatedPrs.length,
        githubRequests: mockGithub.requests.map((r) => ({
          method: r.method,
          path: r.path,
          hasExpectedAuth: r.authorization === `Bearer ${MANAGED_SECRET}`
        }))
      })
    )
    throw err
  } finally {
    requests.unsubscribe(observe)
    if (app) {
      await closeDesktopApp(app).catch(() => undefined)
    }
    await box.close().catch(() => undefined)
    if (!failed && process.env.LODY_E2E_KEEP_TMP !== '1') {
      await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
    } else if (failed) {
      console.log('[gh-pr] preserved temp root:', tmpRoot)
    }
  }
})
