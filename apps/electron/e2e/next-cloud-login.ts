import {
  chromium,
  expect,
  type Browser,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 25000 }
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export interface NextCloudLoginOptions {
  app: ElectronApplication
  page: Page
  workspaceId: string
  email: string
  password: string
  /** Expected origin of the synthetic self-host `/login` page; defaults to loopback-only. */
  expectedSiteOrigin?: string
  /** Optional renderer console lines checked without ever printing matched secrets. */
  consoleLines?: string[]
}

function validateLoginUrl(raw: string, expectedSiteOrigin?: string): void {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('Captured external URL is not a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Captured login URL must use http/https')
  }
  if (expectedSiteOrigin) {
    let expected: URL
    try {
      expected = new URL(expectedSiteOrigin)
    } catch {
      throw new Error('Invalid expectedSiteOrigin option')
    }
    if (parsed.origin !== expected.origin) {
      throw new Error('Captured login URL origin does not match expectedSiteOrigin')
    }
  } else if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error('Captured login URL must target a loopback self-host origin')
  }
  if (parsed.pathname !== '/login') {
    throw new Error('Captured external URL pathname must be /login')
  }
  if (
    parsed.searchParams.get('client_id') !== 'electron' ||
    parsed.searchParams.get('code_challenge_method') !== 'S256' ||
    !parsed.searchParams.get('state') ||
    !parsed.searchParams.get('code_challenge')
  ) {
    throw new Error('Captured /login URL is missing required PKCE parameters')
  }
}

function readCallbackToken(raw: string, loginUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('Desktop callback link is not a valid URL')
  }
  const channel = new URL(loginUrl).searchParams.get('desktop_channel')
  const expectedScheme =
    channel === 'nightly' || channel === 'stable' ? `ai.lody.${channel}:` : 'lody:'
  const protocolOk = parsed.protocol === expectedScheme
  if (
    !protocolOk ||
    parsed.hostname !== 'auth' ||
    parsed.pathname.replace(/\/$/, '') !== '/callback' ||
    parsed.search
  ) {
    throw new Error('Desktop callback link has an unexpected shape')
  }
  const token = new URLSearchParams(parsed.hash.slice(1)).get('token')
  if (!token) {
    throw new Error('Desktop callback link is missing its opaque token fragment')
  }
  return token
}

function collectNonEmptySecrets(
  loginUrl: string,
  callbackToken: string,
  password: string
): string[] {
  const needles: string[] = []
  if (password) needles.push(password)
  if (callbackToken) needles.push(callbackToken)
  try {
    const parsed = new URL(loginUrl)
    const state = parsed.searchParams.get('state')
    const challenge = parsed.searchParams.get('code_challenge')
    if (state) needles.push(state)
    if (challenge) needles.push(challenge)
  } catch {
    // Already validated before use.
  }
  return needles
}

async function assertNoSecretExposure(
  page: Page,
  secrets: string[],
  consoleLines?: string[]
): Promise<void> {
  // Never echo secret values or callback URLs into assertion diffs or logs.
  const text = await page.evaluate(() => document.body.textContent ?? '')
  const domLeaked = secrets.some((needle) => needle.length > 0 && text.includes(needle))
  expect(domLeaked, 'Renderer DOM must not expose passwords or auth tickets').toBe(false)
  if (consoleLines) {
    const logLeaked = secrets.some(
      (needle) => needle.length > 0 && consoleLines.some((line) => line.includes(needle))
    )
    expect(logLeaked, 'Renderer console must not expose passwords or auth tickets').toBe(false)
  }
}

async function completeBrowserLogin(
  loginUrl: string,
  email: string,
  password: string
): Promise<{ callbackUrl: string; callbackToken: string }> {
  let browser: Browser | undefined
  try {
    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      args: [
        '--no-proxy-server',
        ...(process.platform === 'linux' && (process.env.CI || process.getuid?.() === 0)
          ? ['--no-sandbox', '--disable-dev-shm-usage']
          : [])
      ]
    })
    const context = await browser.newContext()
    const authPage = await context.newPage()
    await authPage.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: wait.timeout })
    const emailInput = authPage.locator('input[type="email"]').first()
    const passwordInput = authPage.locator('input[type="password"]').first()
    const submitButton = authPage.locator('button[type="submit"]').first()
    await expect(emailInput).toBeVisible(wait)
    await emailInput.fill(email)
    await passwordInput.fill(password)
    await submitButton.click()
    const callbackAnchor = authPage.locator('a[data-testid="desktop-callback"]').first()
    await expect(callbackAnchor).toBeVisible(wait)
    const callbackUrl = await callbackAnchor.getAttribute('href')
    if (!callbackUrl) {
      throw new Error('Desktop callback anchor is missing href')
    }
    const callbackToken = readCallbackToken(callbackUrl, loginUrl)
    return { callbackUrl, callbackToken }
  } catch {
    // Navigation errors can include the complete authorization URL.
    throw new Error('Synthetic browser login failed')
  } finally {
    await browser?.close().catch(() => undefined)
  }
}

async function emitOpenUrl(app: ElectronApplication, callbackUrl: string): Promise<void> {
  await app.evaluate(({ app }, link) => {
    app.emit('open-url', { preventDefault() {} }, link)
  }, callbackUrl)
}

/**
 * End-to-end verification of `CloudAccount` system-browser PKCE sign-in,
 * workspace authorization, sign-out cleanup, and stale-callback rejection.
 * Never logs, persists, or returns raw login URLs, callback URLs, or tickets.
 */
export async function verifyNextCloudLogin(options: NextCloudLoginOptions): Promise<void> {
  const { app, page, workspaceId, email, password, expectedSiteOrigin, consoleLines } = options
  const status = page.getByTestId('next-cloud-status')
  const account = page.getByTestId('next-cloud-account')
  const signIn = page.getByTestId('next-cloud-sign-in')
  const signOut = page.getByTestId('next-cloud-sign-out')
  const cancel = page.getByTestId('next-cloud-cancel-login')

  await expect(status).toBeVisible(wait)
  await expect(status).toHaveAttribute('data-link', 'connected', wait)
  await expect(status).toHaveAttribute('data-account', 'unverified', wait)
  await expect(account).toBeVisible(wait)
  await expect(signIn).toBeEnabled(wait)
  await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
  await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)

  const captureKey = '__lodyNextCloudLoginCapture'
  await app.evaluate(({ shell }, key) => {
    const holder = globalThis as Record<string, unknown>
    const previous = shell.openExternal.bind(shell)
    const queue: string[] = []
    holder[key] = { previous, queue }
    shell.openExternal = async (url: string) => {
      queue.push(url)
    }
  }, captureKey)

  const secrets: string[] = []
  const requestCallback = async () => {
    await signIn.click()
    await expect(account).toHaveAttribute('data-login-phase', 'waiting', wait)
    let loginUrl: string | undefined
    await expect
      .poll(
        async () => {
          const nextUrl = await app.evaluate((_electron, key) => {
            const holder = globalThis as Record<string, { queue: string[] } | undefined>
            return holder[key]?.queue.shift() ?? null
          }, captureKey)
          if (nextUrl) {
            loginUrl = nextUrl
            return true
          }
          return false
        },
        { timeout: 15000 }
      )
      .toBe(true)

    if (!loginUrl) throw new Error('Expected /login URL from shell.openExternal')
    validateLoginUrl(loginUrl, expectedSiteOrigin)
    const query = new URL(loginUrl).searchParams
    for (const key of ['state', 'code_challenge']) {
      const value = query.get(key)
      if (!value || secrets.includes(value)) throw new Error('Expected fresh PKCE parameters')
    }

    const { callbackUrl, callbackToken } = await completeBrowserLogin(loginUrl, email, password)
    secrets.push(...collectNonEmptySecrets(loginUrl, callbackToken, password))
    return callbackUrl
  }

  try {
    // Complete the browser side but cancel before Desktop receives its callback.
    const cancelled = await requestCallback()
    await cancel.click()
    await expect(account).toHaveAttribute('data-login-phase', 'idle', wait)
    await expect(cancel).toHaveCount(0)
    await expect(signIn).toBeEnabled(wait)
    await emitOpenUrl(app, cancelled)
    await expect(account).toHaveAttribute('data-login-phase', 'error', wait)
    await expect(status).not.toHaveAttribute('data-account', 'verified')
    await expect(signOut).toHaveCount(0)
    await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
    await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
    await assertNoSecretExposure(page, secrets, consoleLines)

    const callbackUrl = await requestCallback()
    if (callbackUrl === cancelled) throw new Error('Expected a fresh login attempt')
    await emitOpenUrl(app, callbackUrl)

    await expect(status).toHaveAttribute('data-account', 'verified', wait)
    await expect(account).toHaveAttribute('data-login-phase', 'authenticated', wait)
    await expect(signOut).toBeEnabled(wait)

    await page.getByRole('button', { name: /Load workspaces|Refresh/ }).click()
    const workspaceRow = page.locator(
      `[data-testid="next-cloud-workspace"][data-workspace-id="${workspaceId}"]`
    )
    await expect(workspaceRow).toBeVisible(wait)
    await assertNoSecretExposure(page, secrets, consoleLines)

    await signOut.click()
    await expect(status).not.toHaveAttribute('data-account', 'verified', wait)
    await expect(signIn).toBeEnabled(wait)
    await expect(signOut).toHaveCount(0)
    await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
    await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
    await expect(page.getByTestId('next-cloud-history')).toHaveCount(0)
    await assertNoSecretExposure(page, secrets, consoleLines)

    // Replaying the consumed callback after sign-out must fail closed and never re-authenticate.
    await emitOpenUrl(app, callbackUrl)
    await expect(account).toHaveAttribute('data-login-phase', 'error', { timeout: 15000 })
    await expect(status).not.toHaveAttribute('data-account', 'verified')
    await expect(signOut).toHaveCount(0)
    await expect(page.getByTestId('next-cloud-workspace')).toHaveCount(0)
    await expect(page.getByTestId('next-cloud-session')).toHaveCount(0)
    await assertNoSecretExposure(page, secrets, consoleLines)
  } finally {
    await app
      .evaluate(({ shell }, key) => {
        const holder = globalThis as Record<
          string,
          { previous: typeof shell.openExternal; queue: string[] } | undefined
        >
        const entry = holder[key]
        if (entry) {
          entry.queue.length = 0
          shell.openExternal = entry.previous
          delete holder[key]
        }
      }, captureKey)
      .catch(() => undefined)
  }
}
