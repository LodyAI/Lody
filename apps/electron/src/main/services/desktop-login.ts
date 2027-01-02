import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { ElectronAuthCallbackSession, ElectronLoginState } from '@lody/shared/electron-ipc'

export type DesktopLoginError = NonNullable<ElectronLoginState['error']>

// Thrown by dependencies when a failure has a more specific user action than
// the phase default. `detail` must not contain credentials.
export class DesktopLoginFailure extends Error {
  readonly code: DesktopLoginError
  constructor(code: DesktopLoginError, detail: string) {
    super(detail)
    this.name = 'DesktopLoginFailure'
    this.code = code
  }
}

export type DesktopLoginFailureReport = {
  attemptId: string | null
  phase: 'waiting' | 'exchanging'
  error: DesktopLoginError
  detail: string | null
  cause: unknown
}

const MAX_DETAIL_LENGTH = 400

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readErrorCode(error: unknown, depth = 0): string | null {
  if (typeof error !== 'object' || error === null || depth > 3) return null
  const record = error as { code?: unknown; cause?: unknown }
  return readString(record.code) ?? readErrorCode(record.cause, depth + 1)
}

const NODE_CERTIFICATE_ERRORS = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID'
])

function readCertificateError(error: unknown, depth = 0): string | null {
  if (typeof error !== 'object' || error === null || depth > 3) return null
  const record = error as { code?: unknown; message?: unknown; cause?: unknown }
  const code = readString(record.code)
  if (code && (NODE_CERTIFICATE_ERRORS.has(code) || /^ERR_CERT_[A-Z_]+$/.test(code))) {
    return code
  }
  // Chromium net.fetch rejects with an Error whose message contains net::ERR_*.
  const chromiumCode = readString(record.message)?.match(/\bnet::(ERR_CERT_[A-Z_]+)\b/)?.[1]
  return chromiumCode ?? readCertificateError(record.cause, depth + 1)
}

// Summarizes an exchange/browser failure for the user and diagnostics: HTTP
// status and Better Auth error code for server rejections, error name/message/
// system code for local failures. Request bodies and headers are never read.
export function describeDesktopLoginFailure(
  error: unknown,
  fallback: DesktopLoginError
): { error: DesktopLoginError; detail: string | null } {
  if (error instanceof DesktopLoginFailure) {
    return { error: error.code, detail: error.message.slice(0, MAX_DETAIL_LENGTH) || null }
  }
  if (typeof error !== 'object' || error === null) {
    return { error: fallback, detail: error === undefined ? null : String(error) }
  }
  const record = error as { status?: unknown; error?: unknown; name?: unknown; message?: unknown }
  let detail: string
  let code = fallback
  if (typeof record.status === 'number') {
    // BetterFetchError: `error` is the parsed JSON body or the response text.
    const body = typeof record.error === 'object' && record.error !== null ? record.error : {}
    const serverCode = readString((body as { code?: unknown }).code)
    const serverMessage =
      readString((body as { message?: unknown }).message) ??
      readString(record.error) ??
      readString(record.message)
    detail = [`HTTP ${record.status}`, serverCode, serverMessage].filter(Boolean).join(' ')
    // 4xx means the server read and refused this one-time code; retrying it is
    // pointless, but a fresh browser attempt is not.
    if (fallback === 'exchange_failed' && record.status >= 400 && record.status < 500) {
      code = 'exchange_rejected'
    }
  } else {
    const name = readString(record.name) ?? 'Error'
    const certificateCode = readCertificateError(error)
    const systemCode = certificateCode ?? readErrorCode(error)
    if (fallback === 'exchange_failed' && certificateCode) {
      code = 'exchange_certificate_failed'
    }
    detail = [`${name}: ${readString(record.message) ?? 'unknown error'}`, systemCode]
      .filter(Boolean)
      .join(' ')
  }
  return { error: code, detail: detail.slice(0, MAX_DETAIL_LENGTH) }
}

type Dependencies = {
  channel?: 'stable' | 'nightly'
  openBrowser: (query: Record<string, string>) => Promise<void>
  exchange: (
    body: { token: string; state: string; code_verifier: string },
    signal: AbortSignal
  ) => Promise<ElectronAuthCallbackSession>
  publish: (state: ElectronLoginState) => void
  authenticated: (session: ElectronAuthCallbackSession) => void
  reportFailure?: (report: DesktopLoginFailureReport) => void
}

// The main process owns the attempt independently of any renderer's lifetime.
// Credentials never enter diagnostics. Only one attempt may exchange at a time.
export class DesktopLogin {
  private snapshot: ElectronLoginState = {
    revision: 0,
    attemptId: null,
    phase: 'idle',
    session: null,
    error: null,
    errorDetail: null
  }
  private attempt: { state: string; verifier: string; controller: AbortController } | null = null
  private timer: ReturnType<typeof setTimeout> | undefined
  private completion: Promise<void> | null = null
  private readonly dependencies: Dependencies

  constructor(dependencies: Dependencies) {
    this.dependencies = dependencies
  }

  getState(): ElectronLoginState {
    return this.snapshot
  }

  private update(value: Partial<ElectronLoginState>): void {
    this.snapshot = { ...this.snapshot, ...value, revision: this.snapshot.revision + 1 }
    this.dependencies.publish(this.snapshot)
  }

  private fail(
    phase: DesktopLoginFailureReport['phase'],
    cause: unknown,
    fallback: DesktopLoginError
  ): void {
    const { error, detail } = describeDesktopLoginFailure(cause, fallback)
    this.update({ phase: 'error', error, errorDetail: detail })
    try {
      this.dependencies.reportFailure?.({
        attemptId: this.snapshot.attemptId,
        phase,
        error,
        detail,
        cause
      })
    } catch {
      /* diagnostics never change the login result */
    }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  async start(): Promise<void> {
    // Do not race a fresh exchange against an older request's cookie writes.
    if (this.snapshot.phase === 'exchanging') return
    this.clearTimer()
    this.attempt?.controller.abort()
    const attempt = {
      state: randomBytes(32).toString('base64url'),
      verifier: randomBytes(32).toString('base64url'),
      controller: new AbortController()
    }
    this.attempt = attempt
    this.update({ attemptId: randomUUID(), phase: 'waiting', error: null, errorDetail: null })
    this.timer = setTimeout(() => {
      if (this.attempt !== attempt) return
      attempt.verifier = ''
      this.update({ phase: 'error', error: 'authorization_expired', errorDetail: null })
    }, 300_000)
    try {
      await this.dependencies.openBrowser({
        client_id: 'electron',
        desktop_channel: this.dependencies.channel ?? 'stable',
        state: attempt.state,
        code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
        code_challenge_method: 'S256'
      })
    } catch (error) {
      if (this.attempt !== attempt || this.snapshot.phase !== 'waiting') return
      this.clearTimer()
      attempt.verifier = ''
      this.fail('waiting', error, 'browser_open_failed')
    }
  }

  async complete(token: string): Promise<void> {
    let payload: { identifier?: unknown; state?: unknown }
    try {
      if (token.length > 16_384) return
      payload = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'))
      if (
        !payload ||
        typeof payload.identifier !== 'string' ||
        !payload.identifier ||
        typeof payload.state !== 'string'
      )
        return
    } catch {
      return
    }
    const attempt = this.attempt
    if (!attempt) {
      // A restarted process cannot redeem an earlier process's PKCE request.
      if (!this.snapshot.session)
        this.update({ phase: 'error', error: 'restart_required', errorDetail: null })
      return
    }
    // Late, foreign, cancelled and already consumed callbacks never touch identity.
    if (payload.state !== attempt.state) return
    if (this.snapshot.phase === 'exchanging') {
      await this.completion
      return
    }
    if (this.snapshot.phase !== 'waiting') return
    this.clearTimer()
    const verifier = attempt.verifier
    const identifier = payload.identifier
    attempt.verifier = ''
    this.update({ phase: 'exchanging', error: null, errorDetail: null })
    const operation = Promise.resolve().then(() =>
      this.dependencies.exchange(
        {
          token: identifier,
          state: attempt.state,
          code_verifier: verifier
        },
        attempt.controller.signal
      )
    )
    let timedOut = false
    const timeout = new Promise<never>((_resolve, reject) => {
      this.timer = setTimeout(() => {
        timedOut = true
        attempt.controller.abort()
        reject(new Error('exchange_timeout'))
      }, 25_000)
    })
    const completion = (async () => {
      try {
        const session = await Promise.race([operation, timeout])
        if (this.attempt !== attempt) return
        this.publishAuthenticated(session)
      } catch (error) {
        if (this.attempt !== attempt) return
        if (timedOut) {
          this.fail(
            'exchanging',
            new DesktopLoginFailure('exchange_timeout', ''),
            'exchange_timeout'
          )
        } else {
          this.fail('exchanging', error, 'exchange_failed')
        }
      } finally {
        if (this.attempt === attempt) this.clearTimer()
      }
    })()
    this.completion = completion
    await completion
    if (this.completion === completion) this.completion = null
  }

  publishAuthenticated(session: ElectronAuthCallbackSession): void {
    this.update({ phase: 'authenticated', session, error: null, errorDetail: null })
    // Post-login services (such as CLI restart) cannot undo authentication.
    try {
      this.dependencies.authenticated(session)
    } catch {
      /* best effort */
    }
  }

  cancel(): void {
    this.clearTimer()
    this.attempt?.controller.abort()
    this.attempt = null
    this.update({ attemptId: null, phase: 'idle', session: null, error: null, errorDetail: null })
  }
}

/**
 * Redacts `ElectronLoginState` for the isolated Next cloud renderer while
 * preserving the strict `ElectronLoginStateSchema` shape. Tokens, session
 * objects, raw error details, and any unexpected fields never leave main.
 */
export function redactNextCloudLoginState(state: ElectronLoginState): ElectronLoginState {
  return {
    revision: state.revision,
    attemptId: state.attemptId,
    phase: state.phase,
    session: null,
    error: state.error,
    errorDetail: null
  }
}

export function readDesktopLoginCallback(url: string, protocol = 'lody'): string | null {
  try {
    if (url.length > 20_000) return null
    const parsed = new URL(url)
    if (parsed.username || parsed.password || parsed.port || parsed.search) {
      return null
    }
    if (parsed.protocol !== `${protocol.toLowerCase()}:`) {
      return null
    }
    const routePath = `${parsed.hostname}${parsed.pathname}`.replace(/^\/+/, '').replace(/\/+$/, '')
    if (routePath !== 'auth/callback') {
      return null
    }
    const token = new URLSearchParams(parsed.hash.slice(1)).get('token')
    return token && token.length > 0 ? token : null
  } catch {
    return null
  }
}

export type ManualLoginCallbackResult =
  | { ok: true }
  | { ok: false; error: 'invalid_url' | 'not_waiting' | 'state_mismatch' }

export function parseManualLoginCallbackUrl(
  rawInput: string,
  protocols: readonly string[]
): string | null {
  const candidate = stripOptionalQuotes(rawInput)
  if (!candidate) return null
  for (const protocol of protocols) {
    const token = readDesktopLoginCallback(candidate, protocol)
    if (token !== null) return token
  }
  return null
}

/**
 * Completes an active browser PKCE login from a manually pasted callback URL
 * (`ai.lody.nightly://auth/callback#token=...`, etc.) when the local test build
 * intentionally does not register any OS URL scheme handler.
 */
export async function submitManualLoginCallbackUrl(options: {
  rawUrl: string
  protocols: readonly string[]
  getPhase: () => ElectronLoginState['phase']
  complete: (token: string) => Promise<void>
  focusWindow?: () => void
}): Promise<ManualLoginCallbackResult> {
  const token = parseManualLoginCallbackUrl(options.rawUrl, options.protocols)
  if (token === null) {
    return { ok: false, error: 'invalid_url' }
  }
  if (options.getPhase() !== 'waiting') {
    return { ok: false, error: 'not_waiting' }
  }
  await options.complete(token)
  if (options.getPhase() === 'waiting') {
    return { ok: false, error: 'state_mismatch' }
  }
  options.focusWindow?.()
  return { ok: true }
}

export function isSelftestAuthCallbackStdinEnabled(input: {
  isPackaged: boolean
  localPlatform: boolean
  env: NodeJS.ProcessEnv
}): boolean {
  return (
    !input.isPackaged &&
    !input.localPlatform &&
    input.env.LODY_E2E === '1' &&
    input.env.LODY_SELFTEST_AUTH_CALLBACK_STDIN === '1'
  )
}

function stripOptionalQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/**
 * Unpackaged coexistence self-test runs skip OS protocol registration so daily
 * Lody installations keep owning `lody://` and `ai.lody.*://`. Accepting the
 * browser's one-time PKCE callback URL on stdin lets the user complete real
 * cloud browser sign-in (OAuth, passkey, email) through the exact same
 * `DesktopLogin.complete` verifier check without hijacking any OS URL scheme.
 */
export function attachSelftestAuthCallbackStdin(options: {
  protocols: readonly string[]
  getPhase: () => ElectronLoginState['phase']
  complete: (token: string) => Promise<void>
  focusWindow?: () => void
  input?: NodeJS.ReadableStream
  output?: Pick<NodeJS.WritableStream, 'write'>
}): {
  onLoginState: (state: ElectronLoginState) => void
  dispose: () => void
} {
  const protocols = Array.from(new Set(options.protocols.filter((p) => p.length > 0)))
  const primaryProtocol = protocols[0] ?? 'ai.lody.stable'
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  let disposed = false
  let lastNotifiedKey = ''

  const writeLine = (message: string): void => {
    if (disposed) return
    try {
      output.write(`${message}\n`)
    } catch {
      /* stdout may already be closed during shutdown */
    }
  }

  const rl = createInterface({ input, terminal: false })
  const onInputError = (): void => {
    dispose()
  }
  input.on('error', onInputError)

  rl.on('line', (rawLine) => {
    if (disposed) return
    const candidate = stripOptionalQuotes(rawLine)
    if (!candidate) return
    let token: string | null = null
    for (const protocol of protocols) {
      token = readDesktopLoginCallback(candidate, protocol)
      if (token !== null) break
    }
    if (token === null) {
      writeLine(
        `[selftest] Ignored input: paste the ${primaryProtocol}://auth/callback#token=... link copied from "Open Lody Desktop".`
      )
      return
    }
    if (options.getPhase() !== 'waiting') {
      writeLine(
        '[selftest] No browser sign-in is waiting; click "Open browser to sign in" in the app first.'
      )
      return
    }
    writeLine('[selftest] Received browser sign-in callback; completing exchange...')
    void Promise.resolve()
      .then(() => options.complete(token))
      .then(() => {
        if (disposed) return
        if (options.getPhase() === 'waiting') {
          writeLine(
            '[selftest] Callback did not match the active sign-in attempt. Copy the latest "Open Lody Desktop" link or start a new sign-in.'
          )
          return
        }
        options.focusWindow?.()
      })
      .catch(() => {
        /* DesktopLogin publishes structured failure state via onLoginState */
      })
  })

  const onLoginState = (state: ElectronLoginState): void => {
    const key = `${state.attemptId ?? 'none'}:${state.phase}:${state.error ?? ''}`
    if (key === lastNotifiedKey) return
    lastNotifiedKey = key
    if (state.phase === 'waiting') {
      writeLine(
        '[selftest] Browser sign-in waiting. In your browser, click "Continue with this account", cancel any prompt to open installed Lody, then right-click "Open Lody Desktop" -> Copy Link, paste it here, and press Enter:'
      )
    } else if (state.phase === 'authenticated') {
      writeLine('[selftest] Browser sign-in succeeded.')
    } else if (state.phase === 'error') {
      writeLine(
        `[selftest] Browser sign-in failed (${state.error ?? 'unknown'}). Start a fresh attempt from the app.`
      )
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    input.off('error', onInputError)
    rl.close()
    input.pause()
  }

  return { onLoginState, dispose }
}
