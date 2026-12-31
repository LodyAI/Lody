import { verifyNextCloudAccount } from './next-cloud-account'
import { verifyNextCloudEncrypted, verifyNextCloudPairing } from './next-cloud-encrypted'
import { verifyNextCloudLogin } from './next-cloud-login'
import { appendFile, readdir, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  _electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'
import { createNextCloudFixture, type NextCloudFixture } from './next-cloud-fixture'
import {
  seedNextCloudHistory,
  verifyHiddenRevocation,
  verifyPagedRevocation,
  verifyNextCloudHistory,
  verifyNextCloudSend,
  verifyNextCloudStop,
  verifyNextCloudWindows,
  verifyNextCloudCreate,
  verifyNextCloudRevocation
} from './next-cloud-history'

const executablePath = require('electron') as string
const electronDir = resolve(__dirname, '..')
const repoRoot = resolve(electronDir, '../..')

const defaultTargetBin = (name: string) => join(repoRoot, 'apps/cli-rs/target/debug', name)
const appServerBin = process.env.LODY_APP_SERVER_BIN?.trim() || defaultTargetBin('lody-app-server')
const rustCliBin =
  process.env.LODY_PARITY_RUST_BIN?.trim() ||
  process.env.LODY_RUST_CLI_BIN?.trim() ||
  defaultTargetBin('lody')
const scriptedAcpBin =
  process.env.LODY_SCRIPTED_ACP_BIN?.trim() || join(dirname(appServerBin), 'lody-scripted-acp')

// Standard cloud Electron logs in via its existing self-host dev auth IPC into
// the isolated profileDir, then the separate Next cloud build reopens that same
// profileDir + dataDir without injecting tokens or mocking host reverse RPCs.
const nextCloudMain =
  process.env.LODY_NEXT_CLOUD_MAIN?.trim() || join(electronDir, 'out/main/index.js')
const standardCloudMain =
  process.env.LODY_STANDARD_CLOUD_MAIN?.trim() ||
  join(electronDir, 'out-standard-cloud/main/index.js')

test.setTimeout(240000)

interface LaunchedDesktop {
  app: ElectronApplication
  page: Page
  consoleLines: string[]
  pageErrors: string[]
  reactErrors: string[]
  describeQuit?: () => Promise<string>
}

// Inspect only this synthetic process after a failed quit and before the
// fixture removes its profile. Never attach logs, paths, IDs or error text.
async function describeQuit(
  mode: 'standard' | 'next',
  profileDir: string,
  dataDir: string,
  pid: number | undefined
) {
  const marker = existsSync(join(profileDir, 'quit-unconfirmed'))
  const resources = new Map<string, string>()
  if (dataDir && pid) {
    const logs = join(dataDir, 'logs')
    for (const name of await readdir(logs).catch(() => [])) {
      if (!/^\d{4}-\d\d-\d\d\.log(?:\.\d+)?$/.test(name)) continue
      const lines = await readFile(join(logs, name), 'utf8').catch(() => '')
      for (const line of lines.split('\n')) {
        const entry = line.split(`[desktop:${pid}] [Electron] Quit `)[1]
        if (!entry) continue
        const step =
          /^resource \{ resource: '(app-server-bridge|e2ee|error-reporting|devbar)', state: '(closing|closed|failed|timeout)' \}$/.exec(
            entry
          )
        if (step) resources.set(step[1]!, step[2]!)
        if (entry.startsWith('persistence unconfirmed') && entry.includes("'renderer'")) {
          resources.set('renderer', 'unconfirmed')
        }
      }
    }
  }
  return `Desktop ${mode} quit marker=${marker} resources=${JSON.stringify(Object.fromEntries(resources))}`
}

async function assertCloudBuildStamp(): Promise<void> {
  const stampPath = join(electronDir, '.cache/e2e-build-stamp.json')
  const stamp = JSON.parse(await readFile(stampPath, 'utf8')) as {
    platform?: string
    mainPreload?: string
    renderer?: string
  }
  expect(stamp.platform, 'Requires isolated VITE_LODY_PLATFORM=cloud build').toBe('cloud')
  expect(stamp.mainPreload).toMatch(/^[0-9a-f]{64}$/)
  expect(stamp.renderer).toMatch(/^[0-9a-f]{64}$/)
}

async function launchElectron(opts: {
  mainEntry: string
  profileDir: string
  consoleLogPath: string
  env: Record<string, string>
}): Promise<LaunchedDesktop> {
  const consoleLines: string[] = []
  const pageErrors: string[] = []
  const reactErrors: string[] = []
  const app = await _electron.launch({
    executablePath,
    cwd: electronDir,
    env: opts.env,
    args: [
      ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
        ? ['--no-sandbox', '--disable-dev-shm-usage']
        : []),
      opts.mainEntry,
      '--user-data-dir=' + opts.profileDir,
      '--lang=en-US',
      '--disable-background-networking',
      '--no-proxy-server',
      '--use-mock-keychain',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'
    ]
  })
  const ctx = app.context()
  ctx.on('weberror', (err) => {
    pageErrors.push(err.error().message)
  })
  ctx.on('console', (msg) => {
    const text = msg.text()
    consoleLines.push(text)
    if (
      msg.type() === 'error' &&
      /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(text)
    ) {
      reactErrors.push(text)
    }
    void appendFile(opts.consoleLogPath, `[${msg.type()}] ${text}\n`)
  })
  const page = await app.firstWindow()
  page.on('dialog', (dialog) => {
    const action = dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss()
    void action.catch(() => undefined)
  })
  const mode = opts.mainEntry === standardCloudMain ? 'standard' : 'next'
  const pid = app.process().pid
  const {
    profileDir,
    env: { LODY_DATA_DIR: dataDir }
  } = opts
  return {
    app,
    page,
    consoleLines,
    pageErrors,
    reactErrors,
    describeQuit: () => describeQuit(mode, profileDir, dataDir, pid)
  }
}

async function closeLaunched(
  desktop: LaunchedDesktop | undefined,
  assertProcessGone: (pid: number) => void | Promise<void>
): Promise<void> {
  if (!desktop) return
  const pid = desktop.app.process().pid
  try {
    const child = desktop.app.process()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        desktop.app.close(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
            reject(new Error('Desktop shutdown did not release the application transport'))
          }, 20000)
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    const detail =
      child.signalCode !== null || child.exitCode !== 0 ? await desktop.describeQuit?.() : undefined
    expect(child.signalCode, detail).toBeNull()
    expect(child.exitCode, detail).toBe(0)
  } finally {
    if (pid) await expect(async () => assertProcessGone(pid)).toPass({ timeout: 15000 })
  }
}

async function assertNoSecretLeak(
  page: Page,
  forbidden: string[],
  consoleLines: string[]
): Promise<void> {
  const domLeaks = await page.evaluate((needles) => {
    const body = document.body.textContent ?? ''
    return needles.filter((needle) => needle.length > 0 && body.includes(needle))
  }, forbidden)
  expect(domLeaks, 'Next cloud UI must not expose forbidden values').toEqual([])
  const logLeaks = forbidden.filter(
    (needle) => needle.length > 0 && consoleLines.some((line) => line.includes(needle))
  )
  expect(logLeaks, 'Renderer console must not expose forbidden values').toEqual([])
}

async function assertUnverifiedStatus(page: Page): Promise<void> {
  const status = page.getByTestId('next-cloud-status')
  await expect(status).toBeVisible({ timeout: 25000 })
  await expect(status).not.toHaveAttribute('data-account', 'verified')
  await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
}

async function watchDisconnect(page: Page): Promise<void> {
  await page.getByTestId('next-cloud-status').evaluate((el) => {
    const observer = new MutationObserver(() => {
      const link = el.getAttribute('data-link')
      if (link === 'disconnected' || link === 'revoked') {
        el.setAttribute('data-saw-disconnect', 'yes')
        observer.disconnect()
      }
    })
    observer.observe(el, { attributes: true, attributeFilter: ['data-link'] })
  })
}

async function killBridge(app: ElectronApplication): Promise<void> {
  const bridgePidBefore = await app.evaluate(({ app }) => {
    const helper = app.getAppMetrics().find((item) => item.name?.includes('app-server-bridge'))
    return helper?.pid ?? null
  })
  expect(bridgePidBefore).not.toBeNull()
  process.kill(bridgePidBefore!)
  await expect
    .poll(
      async () => {
        const pid = await app.evaluate(({ app }) => {
          const helper = app
            .getAppMetrics()
            .find((item) => item.name?.includes('app-server-bridge'))
          return helper?.pid ?? null
        })
        return pid !== null && pid !== bridgePidBefore
      },
      { timeout: 30000 }
    )
    .toBe(true)
}

async function createSelfhostEnv(startDaemon = false) {
  return createNextCloudFixture({
    appServerBin,
    rustCliBin,
    scriptedAcpBin,
    startDaemon
  })
}

/**
 * Shared sign-in prerequisite: logs into the synthetic self-host account via
 * standard cloud Electron, reopens the same profile/data dirs in Next cloud,
 * loads the directory, verifies ownership access, and opens View sessions.
 */
async function signInAndOpenNextSessions(
  ctx: NextCloudFixture,
  paged = false
): Promise<LaunchedDesktop> {
  const {
    workspaceId,
    testAccount: { email, password, userId }
  } = ctx.readyInfo
  let standard: LaunchedDesktop | undefined
  let next: LaunchedDesktop | undefined
  try {
    standard = await launchElectron({
      mainEntry: standardCloudMain,
      profileDir: ctx.profileDir,
      consoleLogPath: ctx.consoleLogPath,
      env: await ctx.buildEnv(false)
    })
    await standard.page.waitForFunction(() => !!Reflect.get(window, 'ipc'))
    const login = await standard.page.evaluate(
      (creds) => Reflect.get(window, 'ipc').invoke('auth.signInWithDevEmailPassword', creds),
      { email, password, rememberMe: true }
    )
    expect((login as { data?: { user?: { id?: string } } })?.data?.user?.id).toBe(userId)
    await standard.page.evaluate(
      (organizationId) => Reflect.get(window, 'ipc').invoke('auth.setActive', { organizationId }),
      workspaceId
    )
    await closeLaunched(standard, ctx.assertProcessGone)
    standard = undefined
    // The sign-in window may close before its app-server finishes discovery.
    // A stale descriptor is harmless only when its synthetic owner has exited.
    const metadata = join(ctx.box.dataDir, 'run', 'app-server.json')
    if (existsSync(metadata)) {
      let previousPid: unknown
      try {
        previousPid = JSON.parse(await readFile(metadata, 'utf8')).pid
      } catch {
        if (existsSync(metadata)) throw new Error('Cannot verify previous app-server release')
      }
      if (typeof previousPid === 'number' && Number.isSafeInteger(previousPid) && previousPid > 0) {
        await ctx.assertProcessGone(previousPid)
      }
    }

    next = await launchElectron({
      mainEntry: nextCloudMain,
      profileDir: ctx.profileDir,
      consoleLogPath: ctx.consoleLogPath,
      env: await ctx.buildEnv(true)
    })
    const status = next.page.getByTestId('next-cloud-status')
    await expect(status).toBeVisible({ timeout: 25000 })
    await expect(status).toHaveAttribute('data-link', 'connected', { timeout: 25000 })
    await expect(status).toHaveAttribute('data-account', 'verified', { timeout: 25000 })

    await next.page.getByRole('button', { name: /Load workspaces|Refresh/ }).click()
    const workspaceRow = next.page.locator(
      `[data-testid="next-cloud-workspace"][data-workspace-id="${workspaceId}"]`
    )
    if (paged) {
      const pager = next.page.getByTestId('next-cloud-dir-pager')
      await expect(pager).toHaveAttribute('data-page', '1', { timeout: 25000 })
      await expect(workspaceRow).toHaveCount(0)
      await pager.getByRole('button', { name: 'Load more' }).click()
      await expect(pager).toHaveAttribute('data-page', '2', { timeout: 25000 })
    }
    await expect(workspaceRow).toBeVisible({ timeout: 25000 })
    await workspaceRow.click()
    const verifyButton = next.page.getByRole('button', { name: 'Verify access' })
    await expect(verifyButton).toBeEnabled({ timeout: 15000 })
    await verifyButton.click()
    const openButton = next.page.getByRole('button', { name: 'View sessions' })
    await expect(openButton).toBeEnabled({ timeout: 25000 })
    await openButton.click()
    await expect(next.page.getByRole('button', { name: 'Close view' })).toBeVisible({
      timeout: 25000
    })
    return next
  } catch (error) {
    await closeLaunched(standard, ctx.assertProcessGone)
    await closeLaunched(next, ctx.assertProcessGone)
    throw error
  }
}

test('desktop next cloud: external browser login, cookie handoff and sign out', async () => {
  await assertCloudBuildStamp()
  const ctx = await createSelfhostEnv(false)
  let next: LaunchedDesktop | undefined
  try {
    next = await launchElectron({
      mainEntry: nextCloudMain,
      profileDir: ctx.profileDir,
      consoleLogPath: ctx.consoleLogPath,
      env: await ctx.buildEnv(true)
    })
    const { workspaceId, testAccount, convexUrl } = ctx.readyInfo
    await verifyNextCloudLogin({
      app: next.app,
      page: next.page,
      email: testAccount.email,
      password: testAccount.password,
      workspaceId,
      expectedSiteOrigin: convexUrl,
      consoleLines: next.consoleLines
    })
    expect(next.pageErrors).toEqual([])
    expect(next.reactErrors).toEqual([])
  } finally {
    try {
      await closeLaunched(next, ctx.assertProcessGone)
    } finally {
      await ctx.close()
    }
  }
})

test('desktop next cloud: signed-out and disconnected states fail closed without leaking workspaces', async () => {
  await assertCloudBuildStamp()
  expect(existsSync(nextCloudMain), `Missing Next cloud build: ${nextCloudMain}`).toBe(true)
  const ctx = await createSelfhostEnv(false)
  const {
    workspaceId,
    workspaceSlug,
    testAccount: { email, password }
  } = ctx.readyInfo
  const forbidden = [email, password, workspaceId, workspaceSlug]
  let next: LaunchedDesktop | undefined
  try {
    next = await launchElectron({
      mainEntry: nextCloudMain,
      profileDir: ctx.profileDir,
      consoleLogPath: ctx.consoleLogPath,
      env: await ctx.buildEnv(true)
    })
    // A disconnect during initial attachment cannot invalidate an established
    // generation. Wait for the authenticated host to report signed-out first.
    const ready = next.page.getByTestId('next-cloud-status')
    await expect(ready).toHaveAttribute('data-account', 'unverified', { timeout: 30000 })
    await expect(ready).toHaveAttribute('data-link', 'connected')
    await assertUnverifiedStatus(next.page)
    await assertNoSecretLeak(next.page, forbidden, next.consoleLines)

    await watchDisconnect(next.page)
    await killBridge(next.app)
    await expect(next.page.getByTestId('next-cloud-status')).toHaveAttribute(
      'data-saw-disconnect',
      'yes',
      { timeout: 30000 }
    )
    await assertUnverifiedStatus(next.page)
    await assertNoSecretLeak(next.page, forbidden, next.consoleLines)

    expect(next.pageErrors).toEqual([])
    expect(next.reactErrors).toEqual([])
  } finally {
    try {
      await closeLaunched(next, ctx.assertProcessGone)
    } finally {
      await ctx.close()
    }
  }
})

test('desktop next cloud: host sign-in carries into Next directory, read-only sessions and disconnect cleanup', async () => {
  await assertCloudBuildStamp()
  expect(
    existsSync(standardCloudMain),
    `Missing standard cloud build for initial host sign-in: ${standardCloudMain}`
  ).toBe(true)
  expect(existsSync(nextCloudMain), `Missing Next cloud build: ${nextCloudMain}`).toBe(true)

  const ctx = await createSelfhostEnv(false)
  const secrets = [ctx.readyInfo.testAccount.password]
  let next: LaunchedDesktop | undefined
  try {
    next = await signInAndOpenNextSessions(ctx)
    const status = next.page.getByTestId('next-cloud-status')
    const sessionRows = next.page.getByTestId('next-cloud-session')
    await expect
      .poll(
        async () => {
          const count = await sessionRows.count()
          const empty = await next!.page.getByText('No sessions in this workspace').isVisible()
          return count > 0 || empty
        },
        { timeout: 15000 }
      )
      .toBe(true)
    await assertNoSecretLeak(next.page, secrets, next.consoleLines)

    await next.page.getByRole('button', { name: 'Close view' }).click()
    await expect(sessionRows).toHaveCount(0, { timeout: 15000 })

    // Killing the bridge must drop link state and clear all cached directory/session projections.
    await watchDisconnect(next.page)
    await killBridge(next.app)
    await expect(status).toHaveAttribute('data-saw-disconnect', 'yes', { timeout: 30000 })
    await expect(next.page.getByTestId('next-cloud-workspace')).toHaveCount(0)
    await expect(sessionRows).toHaveCount(0)
    await assertNoSecretLeak(next.page, secrets, next.consoleLines)

    expect(next.pageErrors).toEqual([])
    expect(next.reactErrors).toEqual([])
  } finally {
    try {
      await closeLaunched(next, ctx.assertProcessGone)
    } finally {
      await ctx.close()
    }
  }
})

test('desktop next cloud: T2 seeded session history paging and live ownership revocation', async () => {
  await assertCloudBuildStamp()
  expect(
    existsSync(standardCloudMain),
    `Missing standard cloud build for initial host sign-in: ${standardCloudMain}`
  ).toBe(true)
  expect(existsSync(nextCloudMain), `Missing Next cloud build: ${nextCloudMain}`).toBe(true)

  const ctx = await createSelfhostEnv(true)
  const secrets = [ctx.readyInfo.testAccount.password]
  let next: LaunchedDesktop | undefined
  try {
    const seed = await seedNextCloudHistory(ctx)
    next = await signInAndOpenNextSessions(ctx)
    await verifyNextCloudAccount(next.page, {
      workspaceId: ctx.readyInfo.workspaceId,
      email: ctx.readyInfo.testAccount.email,
      consoleLines: next.consoleLines
    })
    await verifyNextCloudHistory(next.page, seed)
    const sent = await verifyNextCloudSend(next.page, ctx, seed, next.app)
    const stopped = await verifyNextCloudStop(next.page, ctx, sent)
    const created = await verifyNextCloudCreate(next.page, ctx, stopped)
    await verifyNextCloudRevocation(next.page, ctx, created)
    await assertNoSecretLeak(next.page, secrets, next.consoleLines)
    expect(next.pageErrors).toEqual([])
    expect(next.reactErrors).toEqual([])
  } finally {
    try {
      await closeLaunched(next, ctx.assertProcessGone)
    } finally {
      await ctx.close()
    }
  }
})

test('desktop next cloud: T2 two windows page independently, observe creation and stop the same remote turn', async () => {
  await assertCloudBuildStamp()
  const ctx = await createSelfhostEnv(true)
  let next: LaunchedDesktop | undefined
  try {
    const seed = await seedNextCloudHistory(ctx)
    next = await signInAndOpenNextSessions(ctx)
    const second = await verifyNextCloudWindows(next.app, next.page, ctx, seed)
    for (const page of [next.page, second]) {
      await assertNoSecretLeak(page, [ctx.readyInfo.testAccount.password], next.consoleLines)
    }
    expect(next.pageErrors).toEqual([])
    expect(next.reactErrors).toEqual([])
  } finally {
    try {
      await closeLaunched(next, ctx.assertProcessGone)
    } finally {
      await ctx.close()
    }
  }
})

for (const view of [
  'hidden conversation',
  'idle sessions list',
  'another directory page'
] as const) {
  test(`desktop next cloud: T2 ownership revoked in ${view}`, async () => {
    await assertCloudBuildStamp()
    const ctx = await createSelfhostEnv(true)
    let next: LaunchedDesktop | undefined
    try {
      const seed = await seedNextCloudHistory(ctx)
      const paged = view === 'another directory page'
      if (paged) expect(await ctx.seedDirectory()).toBe(true)
      next = await signInAndOpenNextSessions(ctx, paged)
      if (view === 'hidden conversation') {
        await verifyHiddenRevocation(next.app, next.page, ctx, seed)
      } else if (paged) {
        await verifyPagedRevocation(next.page, ctx, seed)
      } else {
        const sessions = next.page.getByTestId('next-cloud-session')
        await expect(sessions.filter({ hasText: seed.title })).toBeVisible({ timeout: 25000 })
        await expect(next.page.getByTestId('next-cloud-history')).toHaveCount(0)
        await ctx.revoke()
        await expect(next.page.getByTestId('next-cloud-status')).toHaveAttribute(
          'data-link',
          'revoked',
          { timeout: 25000 }
        )
        await expect(sessions).toHaveCount(0)
        await expect(next.page.getByTestId('next-cloud-workspace')).toHaveCount(0)
      }
      await assertNoSecretLeak(next.page, [ctx.readyInfo.testAccount.password], next.consoleLines)
      expect(next.pageErrors).toEqual([])
      expect(next.reactErrors).toEqual([])
    } finally {
      try {
        await closeLaunched(next, ctx.assertProcessGone)
      } finally {
        await ctx.close()
      }
    }
  })
}

test('desktop next cloud: J4 encrypted T3, read, send, check receipt, stop, revoke', async () => {
  await assertCloudBuildStamp()
  await verifyNextCloudEncrypted({
    appServerBin,
    rustCliBin,
    scriptedAcpBin,
    standardCloudMain,
    nextCloudMain,
    launchElectron,
    closeLaunched
  })
})

test('desktop next cloud: J4 pairing via trusted dialog, cancel, approve, restart and revoke', async () => {
  test.setTimeout(240_000)
  await assertCloudBuildStamp()
  await verifyNextCloudPairing({
    appServerBin,
    rustCliBin,
    scriptedAcpBin,
    standardCloudMain,
    nextCloudMain,
    launchElectron,
    closeLaunched
  })
})
