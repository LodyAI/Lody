import { isDate } from 'node:util/types'
import { app, safeStorage, shell } from 'electron'
import { authClient, offlineAuthIdentity } from '../auth'
import { captureElectronMainException } from '../posthog-error-reporting'
import { DesktopLogin, DesktopLoginFailure } from './desktop-login'
import { isLocalPlatform, desktopInstallationProfile } from '../platform'
import { localWorkspacesAvailable } from '../app-server-cutover-switch'
import {
  decodeBetterAuthActiveOrganization,
  decodeBetterAuthOrganizations,
  formatBoundaryDecodeDiagnostic,
  type BoundaryDecodeDiagnostic
} from '@lody/shared/boundary-decode'
import {
  ElectronAuthCallbackSessionSchema,
  isDevEmailPasswordLoginEnabled,
  type ElectronLoginState,
  type ElectronDevEmailPasswordSignInInput
} from '@lody/shared/electron-ipc'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readSessionFromResponse(response: unknown): {
  token: string | null
  userId: string | null
} {
  if (!isRecord(response)) {
    return { token: null, userId: null }
  }

  let token: string | null = null
  let userId: string | null = null

  if ('data' in response) {
    const nested = readSessionFromResponse(response.data)
    token = nested.token
    userId = nested.userId
  }

  if (!token) {
    token = readNonEmptyString(response.token)
  }

  if (!token) {
    const session = asRecord(response.session)
    if (session) {
      token = readNonEmptyString(session.token)
    }
  }

  if (!userId) {
    const user = asRecord(response.user)
    if (user) {
      userId = readNonEmptyString(user.id)
    }
  }

  return { token, userId }
}

function readSessionTokenFromResponse(response: unknown): string | null {
  return readSessionFromResponse(response).token
}

function hasResolvedSession(response: unknown): boolean {
  const { token, userId } = readSessionFromResponse(response)
  return Boolean(token || userId)
}

function readErrorCode(error: unknown): string | null {
  if (!isRecord(error)) {
    return null
  }

  const code = error.code
  if (typeof code === 'string') {
    return code
  }

  const cause = error.cause
  if (!cause) {
    return null
  }
  return readErrorCode(cause)
}

function isRetryableNetworkError(error: unknown): boolean {
  const code = readErrorCode(error)
  if (!code) {
    return false
  }

  return (
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_SOCKET' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ENETUNREACH' ||
    code === 'EAI_AGAIN'
  )
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function readRequiredString(input: Record<string, unknown>, key: string, context: string): string {
  const value = input[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${context}: "${key}" must be a non-empty string`)
  }
  return value
}

function readOptionalString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key]
  if (typeof value !== 'string' || value.length === 0) {
    return undefined
  }
  return value
}

function readOptionalBoolean(input: Record<string, unknown>, key: string): boolean | undefined {
  const value = input[key]
  if (typeof value !== 'boolean') {
    return undefined
  }
  return value
}

function parseInviteRole(value: unknown): 'member' | 'admin' | 'owner' {
  if (value === 'member' || value === 'admin' || value === 'owner') {
    return value
  }
  throw new Error('organization.inviteMember: "role" must be one of member/admin/owner')
}

function parseObjectInput(input: unknown, context: string): Record<string, unknown> {
  if (!isRecord(input)) {
    throw new Error(`${context}: payload must be an object`)
  }
  return input
}

type SessionQueryOptions = {
  fetchOptions?: {
    headers?: {
      Authorization?: string
    }
  }
}

function parseSessionQueryOptions(input: unknown): SessionQueryOptions | undefined {
  if (input === undefined) {
    return undefined
  }
  if (!isRecord(input)) {
    throw new Error('getSession: options must be an object')
  }

  const result: SessionQueryOptions = {}
  const fetchOptions = input.fetchOptions
  if (!isRecord(fetchOptions)) {
    return result
  }

  const headers = fetchOptions.headers
  if (!isRecord(headers)) {
    result.fetchOptions = {}
    return result
  }

  const authorization = headers.Authorization
  if (typeof authorization === 'string' && authorization.length > 0) {
    result.fetchOptions = {
      headers: {
        Authorization: authorization
      }
    }
    return result
  }

  result.fetchOptions = {}
  return result
}

type AuthorizedRequestOptions = {
  fetchOptions?: {
    headers?: {
      Authorization?: string
      authorization?: string
    }
    signal?: AbortSignal
  }
}

function readBearerTokenFromInput(input: unknown): string | null {
  if (!isRecord(input)) {
    return null
  }

  const fetchOptions = asRecord(input.fetchOptions)
  const headers = asRecord(fetchOptions?.headers)
  const authorization =
    readNonEmptyString(headers?.Authorization) ?? readNonEmptyString(headers?.authorization)
  if (!authorization) {
    return null
  }

  const bearerPrefix = 'Bearer '
  if (!authorization.startsWith(bearerPrefix)) {
    return null
  }

  const token = authorization.slice(bearerPrefix.length).trim()
  return token.length > 0 ? token : null
}

function getElectronAuthCookieHeader(): string | null {
  const getCookie = (authClient as { getCookie?: () => string }).getCookie
  if (typeof getCookie !== 'function') {
    return null
  }

  const cookie = getCookie()
  return typeof cookie === 'string' && cookie.trim().length > 0 ? cookie : null
}

function readSessionTokenFromCookieHeader(cookieHeader: string | null): string | null {
  if (!cookieHeader) {
    return null
  }

  const cookies = cookieHeader
    .split(';')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)

  for (const cookie of cookies) {
    const equalsIndex = cookie.indexOf('=')
    if (equalsIndex <= 0) {
      continue
    }

    const name = cookie.slice(0, equalsIndex).trim()
    if (!name.endsWith('session_token')) {
      continue
    }

    const rawValue = cookie.slice(equalsIndex + 1).trim()
    if (rawValue.length === 0) {
      continue
    }

    try {
      return decodeURIComponent(rawValue)
    } catch {
      return rawValue
    }
  }

  return null
}

function withAuthorization<T extends Record<string, unknown>>(
  input: T,
  sessionToken: string | null
): T & AuthorizedRequestOptions {
  if (!sessionToken) {
    return input as T & AuthorizedRequestOptions
  }

  const fetchOptions = asRecord(input.fetchOptions)
  const headers = asRecord(fetchOptions?.headers)

  return {
    ...input,
    fetchOptions: {
      ...(fetchOptions ?? {}),
      headers: {
        ...(headers ?? {}),
        Authorization: `Bearer ${sessionToken}`
      }
    }
  }
}

function hasResponseError(response: unknown): boolean {
  return isRecord(response) && 'error' in response && response.error != null
}

// Bound on how long a session query may wait on the network before the cached
// fallback kicks in. Must stay well under the renderer's own 10s auth-query
// timeout so an offline/hung network serves the cached session instead of
// surfacing ElectronAuthQueryTimeoutError to every consumer.
const AUTH_SESSION_NETWORK_TIMEOUT_MS = 5_000
// One desktop operation can ask for the same host credential many times in
// sequence. Bound reuse from the network answer, never from the last read.
const APP_SERVER_SESSION_REUSE_MS = 5_000

// The timeout bounds the caller's wait, not the request: a slow first request
// (e.g. proxy resolution at startup) may still succeed, and `onLateResult`
// receives that answer so it is not discarded.
async function withSessionNetworkTimeout<T>(
  promise: Promise<T>,
  onLateResult?: (result: T) => void,
  signal?: AbortSignal
): Promise<T> {
  signal?.throwIfAborted()
  let timeoutId: ReturnType<typeof setTimeout> | null = null
  let onAbort: (() => void) | null = null
  const abortPromise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      if (onLateResult) promise.then(onLateResult, () => {})
      reject(
        new Error(`getSession network call timed out after ${AUTH_SESSION_NETWORK_TIMEOUT_MS}ms`)
      )
    }, AUTH_SESSION_NETWORK_TIMEOUT_MS)
    if (signal) {
      onAbort = () => {
        reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  try {
    return await Promise.race([promise, abortPromise])
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId)
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
  }
}

function readResponseErrorStatus(response: unknown): number | null {
  if (!isRecord(response)) {
    return null
  }
  const error = asRecord(response.error)
  if (!error) {
    return null
  }
  return typeof error.status === 'number' ? error.status : null
}

// A definitive "you are not signed in" answer from the auth server: no
// resolved session and either a clean empty body or an auth-shaped rejection.
// 5xx/status-0 error bodies are NOT definitive — the server (or the path to
// it) is broken, which must not be conflated with being logged out.
const SIGNED_OUT_RESPONSE = {
  data: null,
  error: { status: 401, code: 'UNAUTHORIZED', message: 'Not signed in' }
}

function readStoredSessionCookieState(): 'present' | 'absent' | 'unreadable' {
  try {
    return readSessionTokenFromCookieHeader(getElectronAuthCookieHeader()) !== null
      ? 'present'
      : 'absent'
  } catch {
    return 'unreadable'
  }
}

/**
 * Nobody signed in, so there is nothing to ask the server. An app with local workspaces
 * promises no contact with it before that.
 */
function signedOutLocally(options: unknown): boolean {
  if (!localWorkspacesAvailable() || readBearerTokenFromInput(options)) return false
  // Unreadable storage is no proof of being signed out.
  return readStoredSessionCookieState() === 'absent'
}

/**
 * Whether Electron main holds a stored cloud auth session at window creation time.
 * Shares `readStoredSessionCookieState()` with `signedOutLocally()` so a cleared cookie
 * never contradicts main's signed-out short-circuit; falls back to `offlineAuthIdentity`
 * only when reading the cookie store throws.
 */
export function hasStoredDesktopAuthSession(): boolean {
  if (isLocalPlatform()) return false
  const cookieState = readStoredSessionCookieState()
  if (cookieState !== 'unreadable') return cookieState === 'present'
  try {
    return offlineAuthIdentity.exists()
  } catch {
    return false
  }
}

function isDefinitiveUnauthenticatedResponse(response: unknown): boolean {
  if (hasResolvedSession(response)) {
    return false
  }
  const status = readResponseErrorStatus(response)
  if (status === null) {
    return !hasResponseError(response)
  }
  return status === 401 || status === 403 || status === 404
}

function unwrapResponseData(response: unknown): unknown {
  if (!isRecord(response)) {
    return null
  }

  if ('data' in response) {
    return response.data ?? null
  }

  return response
}

function replaceResponseData(response: unknown, nextData: unknown): unknown {
  if (isRecord(response) && 'data' in response) {
    return {
      ...response,
      data: nextData
    }
  }
  return nextData
}

function logAuthServiceBoundaryDiagnostic(diagnostic: BoundaryDecodeDiagnostic): void {
  console.warn(`[Auth] ${formatBoundaryDecodeDiagnostic(diagnostic)}`)
}

function sanitizeOrganizationsResponse(boundary: string, response: unknown): unknown {
  if (hasResponseError(response)) {
    return response
  }
  const decoded = decodeBetterAuthOrganizations(boundary, unwrapResponseData(response), {
    onDiagnostic: logAuthServiceBoundaryDiagnostic
  })
  if (!decoded.ok) {
    return {
      data: null,
      error: {
        message: decoded.error.message,
        code: 'MALFORMED_RESPONSE'
      }
    }
  }
  return replaceResponseData(response, decoded.data)
}

function sanitizeActiveOrganizationResponse(boundary: string, response: unknown): unknown {
  if (hasResponseError(response)) {
    return response
  }
  const decoded = decodeBetterAuthActiveOrganization(boundary, unwrapResponseData(response), {
    onDiagnostic: logAuthServiceBoundaryDiagnostic
  })
  if (!decoded.ok) {
    return {
      data: null,
      error: {
        message: decoded.error.message,
        code: 'MALFORMED_RESPONSE'
      }
    }
  }
  return replaceResponseData(response, decoded.data)
}

function withSessionTokenInResponse(response: unknown, sessionToken: string | null): unknown {
  if (!sessionToken || readSessionTokenFromResponse(response)) {
    return response
  }
  if (!isRecord(response)) {
    return response
  }

  if (isRecord(response.data)) {
    const session = isRecord(response.data.session) ? response.data.session : {}
    return {
      ...response,
      data: {
        ...response.data,
        session: {
          ...session,
          token: sessionToken
        }
      }
    }
  }

  const session = isRecord(response.session) ? response.session : {}
  return {
    ...response,
    session: {
      ...session,
      token: sessionToken
    }
  }
}

export type NextSignOutOwner = {
  readonly userId: string
  readonly token: string
  readonly generation: number
}

export type BootstrapSession = {
  token: string
  /**
   * The user id behind the session token. Null when only the cookie fallback
   * yielded a token (no JSON body to read the user from). Used by the CLI to
   * detect when its existing credentials.json belongs to a different user
   * than the desktop app session and re-bootstrap accordingly.
   */
  userId: string | null
}

export class AuthService {
  readonly login: DesktopLogin

  constructor(
    onLoginState: (state: ElectronLoginState) => void = () => {},
    onAuthenticated: () => void = () => {},
    options?: { siteOrigin?: string }
  ) {
    const loginSiteOrigin = options?.siteOrigin
    this.login = new DesktopLogin({
      channel:
        desktopInstallationProfile.releaseChannel === 'nightly' ||
        desktopInstallationProfile.releaseChannel === 'next-test'
          ? 'nightly'
          : 'stable',
      openBrowser: async (query) => {
        // The exchange response stores its session cookie through safeStorage.
        // Fail before the browser round trip instead of after the one-time code
        // has been redeemed and the cookie cannot be kept.
        if (!safeStorage.isEncryptionAvailable()) {
          throw new DesktopLoginFailure(
            'secure_storage_unavailable',
            'safeStorage.isEncryptionAvailable() returned false'
          )
        }
        const url = new URL(
          '/login',
          loginSiteOrigin || import.meta.env.VITE_SITE_URL || 'https://lody.ai'
        )
        url.search = new URLSearchParams(query).toString()
        await shell.openExternal(url.toString(), { activate: true })
      },
      exchange: async (body, signal) =>
        await this.enqueueAuthOperation(async () => {
          signal.throwIfAborted()
          const response = await authClient.$fetch('/electron/token', {
            method: 'POST',
            body,
            signal,
            throw: true
          })
          signal.throwIfAborted()
          const record =
            isRecord(response) && isRecord(response.data) ? response.data : asRecord(response)
          const { token } = readSessionFromResponse(response)
          const session = ElectronAuthCallbackSessionSchema.parse({
            session: { ...(asRecord(record?.session) ?? {}), token },
            user: record?.user
          })
          this.authGeneration += 1
          if (this.nextTransition === 'browser') this.nextTransition = null
          this.rememberSessionToken(session.session.token)
          this.lastResolvedSessionResponse = session
          this.verifiedCookie = null
          this.retainOfflineIdentity(session.session.token, session.user.id)
          this.notifyCachedSessionIdentity()
          return session
        }),
      publish: (state) => {
        if (this.nextTransition === 'browser' && state.phase === 'error') {
          this.nextTransition = 'retired'
        }
        onLoginState(state)
      },
      authenticated: () => onAuthenticated(),
      reportFailure: ({ attemptId, phase, error, detail, cause }) => {
        console.error(
          `[Auth] Desktop login failed: ${error} during ${phase} (attempt ${attemptId ?? 'none'}): ${detail ?? 'no detail'}`,
          cause
        )
        void captureElectronMainException(new Error(`Desktop login ${error}: ${detail ?? ''}`), {
          component: 'desktop-login',
          extra: { login_error: error, login_phase: phase, login_error_detail: detail }
        })
      }
    })
  }

  // Next Cloud leaves the old account fenced once the writer is retired.
  // Only a fresh successful exchange can make an account usable again.
  private nextTransition: 'preparing' | 'browser' | 'retired' | { cookie: string } | null = null

  isAccountRetiring(): boolean {
    return this.nextTransition !== null
  }

  private retireNextAccount(transition: NonNullable<AuthService['nextTransition']>): void {
    if (this.nextTransition && !(this.nextTransition === 'retired' && transition === 'preparing')) {
      throw new Error('account_transition_pending')
    }
    this.nextTransition = transition
    this.authGeneration += 1
    for (const entry of this.inFlightSessionRequests.values()) entry.controller.abort()
    this.clearInFlightSessionRequests()
  }

  async startLogin(retire?: () => Promise<void>): Promise<void> {
    if (isLocalPlatform()) throw new Error('Cloud authentication is unavailable in local mode')
    if (this.login.getState().phase === 'exchanging') return
    if (retire && this.nextTransition !== 'browser') {
      const previous = this.nextTransition
      this.retireNextAccount('preparing')
      try {
        await retire()
        this.lastResolvedSessionResponse = null
        this.lastKnownSessionToken = null
        this.nextTransition = 'browser'
      } catch (error) {
        this.nextTransition = previous
        throw error
      }
    } else {
      this.authGeneration += 1
      this.verifiedCookie = null
    }
    await this.login.start()
  }

  cancelNextLogin(revision: number): void {
    const login = this.login.getState()
    if (
      this.nextTransition !== 'browser' ||
      login.phase !== 'waiting' ||
      !Number.isSafeInteger(revision) ||
      revision !== login.revision
    ) {
      throw new Error('login_changed')
    }
    this.nextTransition = 'retired'
    this.login.cancel()
  }

  async withNextSignOut(
    revision: number | undefined,
    action: (owner: NextSignOutOwner) => Promise<void>
  ): Promise<void> {
    const { userId, token } = readSessionFromResponse(this.lastResolvedSessionResponse)
    const cookie = readSessionTokenFromCookieHeader(getElectronAuthCookieHeader())
    const login = this.login.getState()
    if (
      !Number.isSafeInteger(revision) ||
      revision !== login.revision ||
      login.phase === 'waiting' ||
      login.phase === 'exchanging' ||
      !userId ||
      !token ||
      !cookie ||
      (cookie !== token && !cookie.startsWith(`${token}.`))
    )
      throw new Error('account_changed')
    const generation = this.authGeneration
    this.retireNextAccount({ cookie })
    try {
      await action({ userId, token, generation })
    } finally {
      this.nextTransition = null
    }
  }

  private checkSignOutCookie(): void {
    if (
      this.nextTransition &&
      typeof this.nextTransition === 'object' &&
      readSessionTokenFromCookieHeader(getElectronAuthCookieHeader()) !== this.nextTransition.cookie
    )
      throw new Error('account_changed')
  }

  // The desktop renderer holds the working Better Auth session token in its own
  // localStorage (lody_auth_token) and passes it as a bearer on every auth IPC.
  // The main process has no other handle on it: under @better-auth/electron the
  // raw getSession + auth cookie come back without a token. So we cache the most
  // recent token that successfully resolved a session here, and let CLI
  // bootstrap reuse it — otherwise an already-logged-in desktop can never hand
  // the CLI a session token and the daemon loops on "Electron session is not
  // ready yet".
  private lastKnownSessionToken: string | null = null
  private authOperation: Promise<void> = Promise.resolve()
  private authGeneration = 0
  // Advances on every committed session answer (resolved or definitively
  // rejected). A late reply commits only if no answer was committed after its
  // request started: an empty cache alone cannot tell "never answered" from
  // "rejected", and a rejection does not change the auth generation.
  private sessionAnswerRevision = 0

  // Offline identity authority (specs/local-first-two-plane.md): the last
  // session response that actually resolved a user this run. Served when the
  // network is unreachable/hung so local-first functionality never blocks on a
  // cloud auth round-trip. Authentication generation changes and definitive
  // unauthenticated responses clear it; transport failures never sign the user
  // out by themselves.
  private lastResolvedSessionResponse: unknown = null
  private verifiedCookie: {
    generation: number
    cookie: string
    verifiedAt: number
    expiresAt: number
  } | null = null
  private readonly inFlightSessionRequests = new Map<
    string,
    {
      promise: Promise<unknown>
      controller: AbortController
      waiters: number
    }
  >()
  private sessionCookieErrorSeq = 0
  private identityListeners = new Set<() => void>()

  subscribeCachedSessionIdentity(listener: () => void): () => void {
    this.identityListeners.add(listener)
    return () => {
      this.identityListeners.delete(listener)
    }
  }

  private notifyCachedSessionIdentity(): void {
    for (const listener of this.identityListeners) {
      try {
        listener()
      } catch {
        console.warn('[Auth] e2ee_identity_observer_failed')
      }
    }
  }

  /** Local E2EE identity only; never starts an authentication request. */
  getCachedSessionIdentity(options?: unknown): {
    userId: string | null
    generation: number
    source: 'network' | 'offline' | null
  } {
    if (this.nextTransition) return { userId: null, generation: this.authGeneration, source: null }
    const resolved = readSessionFromResponse(this.lastResolvedSessionResponse).userId
    if (resolved) return { userId: resolved, generation: this.authGeneration, source: 'network' }
    const supplied = readBearerTokenFromInput(options)
    // An explicit renderer bearer must itself match. A different bearer cannot
    // borrow a cookie's offline identity or choose another account's directory.
    try {
      let cookie: string | null = null
      if (!supplied) {
        try {
          cookie = readSessionTokenFromCookieHeader(getElectronAuthCookieHeader())
        } catch {
          console.warn('[Auth] e2ee_identity_cookie_unavailable')
        }
      }
      const userId = supplied
        ? offlineAuthIdentity.read(supplied)
        : (offlineAuthIdentity.read(cookie) ?? offlineAuthIdentity.read(this.lastKnownSessionToken))
      if (userId && supplied) this.rememberSessionToken(supplied)
      return { userId, generation: this.authGeneration, source: userId ? 'offline' : null }
    } catch {
      console.warn('[Auth] e2ee_offline_identity_read_failed')
      return { userId: null, generation: this.authGeneration, source: null }
    }
  }

  /**
   * Returns a verified account id only when paired with the currently verified
   * session or directly bound to the persisted auth cookie. Never borrows a
   * cached renderer bearer's identity when an unrecognized cookie is present.
   */
  getVerifiedSessionAccountId(): string | null {
    if (this.nextTransition) return null
    const resolved = readSessionFromResponse(this.lastResolvedSessionResponse)
    if (resolved.token && resolved.userId) return resolved.userId
    try {
      const cookie = readSessionTokenFromCookieHeader(getElectronAuthCookieHeader())
      if (cookie) {
        return offlineAuthIdentity.read(cookie)
      }
    } catch {
      console.warn('[Auth] e2ee_identity_cookie_unavailable')
    }
    return null
  }

  private retainOfflineIdentity(token: string | null, userId: string | null): void {
    if (!token || !userId) return
    try {
      offlineAuthIdentity.remember(token, userId)
    } catch {
      // Saving an optional local identity cannot undo a successful cloud login.
      console.warn('[Auth] e2ee_offline_identity_write_failed')
    }
  }

  private clearOfflineIdentity(): void {
    this.lastKnownSessionToken = null
    try {
      offlineAuthIdentity.clear()
    } catch {
      console.warn('[Auth] e2ee_offline_identity_clear_failed')
    }
  }

  private rememberSessionToken(token: string | null | undefined): void {
    if (typeof token === 'string' && token.length > 0) {
      this.lastKnownSessionToken = token
    }
  }

  private async enqueueAuthOperation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.authOperation.then(operation, operation)
    this.authOperation = result.then(
      () => undefined,
      () => undefined
    )
    return await result
  }

  async signInWithDevEmailPassword(input: ElectronDevEmailPasswordSignInInput): Promise<unknown> {
    if (
      !isDevEmailPasswordLoginEnabled({
        isPackaged: app.isPackaged
      })
    ) {
      throw new Error('Dev email/password login is disabled')
    }

    const generation = ++this.authGeneration
    this.lastResolvedSessionResponse = null
    this.clearInFlightSessionRequests()
    this.login.cancel()
    return await this.enqueueAuthOperation(async () => {
      if (generation !== this.authGeneration) {
        throw new Error('Dev email/password login was superseded')
      }

      // Password login stays in Electron's own Better Auth client so its session
      // cookie is stored in the Desktop profile, never borrowed from the browser.
      // Do not log this input: it contains the user's password.
      const result = await authClient.signIn.email(input)
      if (generation !== this.authGeneration) {
        throw new Error('Dev email/password login was superseded')
      }
      const { token, userId } = readSessionFromResponse(result)
      if (!result.error && token && userId) {
        const data = asRecord(result.data)
        const session = ElectronAuthCallbackSessionSchema.parse({
          session: { ...asRecord(data?.session), token },
          user: data?.user
        })
        this.authGeneration += 1
        this.clearInFlightSessionRequests()
        this.commitResolvedSession(session, token, token)
        this.login.publishAuthenticated(session)
      }
      return result
    })
  }

  async signOut(): Promise<void> {
    this.checkSignOutCookie()
    this.authGeneration += 1
    this.lastResolvedSessionResponse = null
    this.clearInFlightSessionRequests()
    this.clearOfflineIdentity()
    this.notifyCachedSessionIdentity()
    this.login.cancel()
    await this.enqueueAuthOperation(async () => {
      try {
        this.checkSignOutCookie()
        await authClient.signOut()
      } finally {
        this.lastKnownSessionToken = null
        this.lastResolvedSessionResponse = null
        this.verifiedCookie = null
      }
    })
  }

  async getSessionToken(options?: unknown, signal?: AbortSignal): Promise<string | null> {
    signal?.throwIfAborted()
    if (this.nextTransition) return null
    const explicitBearerToken = readBearerTokenFromInput(options)
    if (explicitBearerToken) {
      // A renderer-supplied bearer (localStorage `lody_auth_token`) can be stale
      // even when the durable session is fine. Returning it unconditionally let a
      // stale token shadow a valid session, so org/convex/email calls would 401
      // while getSession() stayed green. Mirror getSession()'s validate-and-fallback
      // here: resolve the session for this bearer and trust only the token it
      // actually yields, so both entry points agree on the same session.
      let verified: unknown
      try {
        verified = await this.getSession(options, signal)
      } catch (error) {
        if (signal?.aborted) throw error
        // A transport failure is no verdict on either credential. Hand the
        // request the durable cookie (else this bearer) for the server to
        // authenticate, instead of failing it or waiting on a second hung check.
        console.warn('[Auth] Session verification unavailable; using stored credential', error)
        return (
          readSessionTokenFromCookieHeader(getElectronAuthCookieHeader()) ?? explicitBearerToken
        )
      }
      const verifiedToken = readSessionTokenFromResponse(verified)
      if (verifiedToken) {
        return verifiedToken
      }
    }

    const session = await this.getBootstrapSession(signal)
    return session?.token ?? null
  }

  /** Only ordinary host requests may reuse a recent, verified session cookie. */
  getCachedBootstrapSession(): BootstrapSession | null {
    if (this.nextTransition) return null
    const verified = this.verifiedCookie
    if (!verified || verified.generation !== this.authGeneration) return null
    const now = Date.now()
    if (now < verified.verifiedAt || now >= verified.expiresAt) return null
    try {
      if (readSessionTokenFromCookieHeader(getElectronAuthCookieHeader()) !== verified.cookie)
        return null
    } catch {
      return null
    }
    const { token, userId } = readSessionFromResponse(this.lastResolvedSessionResponse)
    return token && userId ? { token, userId } : null
  }

  async getBootstrapSession(signal?: AbortSignal): Promise<BootstrapSession | null> {
    signal?.throwIfAborted()
    if (this.nextTransition) return null
    const generation = this.authGeneration
    try {
      // Through this.getSession() (not the raw client) so CLI bootstrap gets
      // the same bounded network timeout + cached-session fallback: an offline
      // desktop that already resolved a session this run can still hand the
      // CLI its token instead of hanging on a dead network.
      const response = await this.getSession(undefined, signal)
      const { token, userId } = readSessionFromResponse(response)
      if (token) {
        if (generation !== this.authGeneration) return null
        this.rememberSessionToken(token)
        return { token, userId }
      }
    } catch (error) {
      if (signal?.aborted) throw error
      console.warn('[Auth] Failed to resolve session for CLI bootstrap', error)
    }

    signal?.throwIfAborted()
    if (this.nextTransition) return null
    const cookieToken = readSessionTokenFromCookieHeader(getElectronAuthCookieHeader())
    if (cookieToken) {
      if (generation !== this.authGeneration) return null
      return { token: cookieToken, userId: null }
    }

    // Last resort: reuse the session token the renderer most recently
    // authenticated with. Re-validate it through getSession first; only hand it
    // to the CLI if it still resolves a live session, otherwise drop it so we
    // never bootstrap with a stale (e.g. logged-out) token.
    const cachedToken = this.lastKnownSessionToken
    if (cachedToken) {
      try {
        const verified = await this.getSession(
          {
            fetchOptions: { headers: { Authorization: `Bearer ${cachedToken}` } }
          },
          signal
        )
        if (hasResolvedSession(verified)) {
          if (generation !== this.authGeneration) return null
          const { token, userId } = readSessionFromResponse(verified)
          // getSession may not echo the token back even for a valid session, so
          // fall back to the cached bearer — it IS the session token.
          return { token: token ?? cachedToken, userId }
        }
      } catch (error) {
        if (signal?.aborted) throw error
        console.warn('[Auth] Failed to verify cached session token for CLI bootstrap', error)
        return null
      }
      if (generation === this.authGeneration) this.lastKnownSessionToken = null
    }

    return null
  }

  // Commits a session the server resolved. `sessionToken` is attached to the
  // response when it lacks one; `confirmedToken` is the credential proven live.
  private commitResolvedSession(
    response: unknown,
    sessionToken: string | null,
    confirmedToken: string | null,
    verifiedCookie?: string
  ): unknown {
    const resolved = withSessionTokenInResponse(response, sessionToken)
    this.sessionAnswerRevision += 1
    this.verifiedCookie = null
    if (
      verifiedCookie &&
      confirmedToken &&
      (verifiedCookie === confirmedToken || verifiedCookie.startsWith(`${confirmedToken}.`))
    ) {
      const verifiedAt = Date.now()
      const data = asRecord(asRecord(response)?.data) ?? asRecord(response)
      const expiry = asRecord(data?.session)?.expiresAt
      let expiresAt = verifiedAt + APP_SERVER_SESSION_REUSE_MS
      if (expiry != null) {
        const end =
          typeof expiry === 'string'
            ? Date.parse(expiry)
            : isDate(expiry)
              ? expiry.getTime()
              : expiry
        expiresAt = typeof end === 'number' && Number.isFinite(end) ? Math.min(expiresAt, end) : 0
      }
      if (expiresAt > verifiedAt) {
        this.verifiedCookie = {
          generation: this.authGeneration,
          cookie: verifiedCookie,
          verifiedAt,
          expiresAt
        }
      }
    }
    if (!confirmedToken) this.clearOfflineIdentity()
    this.rememberSessionToken(confirmedToken)
    this.lastResolvedSessionResponse = resolved
    this.retainOfflineIdentity(confirmedToken, readSessionFromResponse(resolved).userId)
    this.notifyCachedSessionIdentity()
    return resolved
  }

  private commitDefinitiveRejection(): void {
    this.sessionAnswerRevision += 1
    this.verifiedCookie = null
    this.lastResolvedSessionResponse = null
    this.clearOfflineIdentity()
    this.notifyCachedSessionIdentity()
  }

  // A session answer that arrived after its caller timed out still seeds the
  // offline fallback, so the caller's retry is served instead of timing out
  // again. It never overrides an answer committed after its request started
  // (including a definitive rejection) or crosses an auth generation.
  private commitLateSession(
    generation: number,
    answerRevision: number,
    response: unknown,
    token: string | null
  ): void {
    if (
      generation !== this.authGeneration ||
      answerRevision !== this.sessionAnswerRevision ||
      this.lastResolvedSessionResponse !== null ||
      !hasResolvedSession(response) ||
      !token
    ) {
      return
    }
    this.commitResolvedSession(response, token, readSessionTokenFromResponse(response) ?? token)
  }

  private clearInFlightSessionRequests(): void {
    this.verifiedCookie = null
    this.inFlightSessionRequests.clear()
  }

  async getSession(options?: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.nextTransition) return SIGNED_OUT_RESPONSE
    const generation = this.authGeneration
    const parsedOptions = parseSessionQueryOptions(options)
    let cookieAtStart: string | null = null
    let cookieKey = ''
    try {
      cookieAtStart = readSessionTokenFromCookieHeader(getElectronAuthCookieHeader())
      cookieKey = cookieAtStart ?? ''
    } catch {
      cookieKey = `unreadable:${++this.sessionCookieErrorSeq}`
    }
    const dedupeKey = `${generation}\0${parsedOptions?.fetchOptions?.headers?.Authorization ?? ''}\0${cookieKey}`
    let entry = this.inFlightSessionRequests.get(dedupeKey)
    if (!entry) {
      this.verifiedCookie = null
      const controller = new AbortController()
      const created: {
        promise: Promise<unknown>
        controller: AbortController
        waiters: number
      } = {
        promise: Promise.resolve(undefined),
        controller,
        waiters: 0
      }
      created.promise = this.fetchAndResolveSession(
        generation,
        options,
        parsedOptions,
        cookieAtStart,
        controller.signal
      ).finally(() => {
        if (this.inFlightSessionRequests.get(dedupeKey) === created) {
          this.inFlightSessionRequests.delete(dedupeKey)
        }
      })
      // Prevent unhandled rejections if all waiters abort before the shared request settles.
      void created.promise.catch(() => {})
      this.inFlightSessionRequests.set(dedupeKey, created)
      entry = created
    }
    entry.waiters += 1
    const activeEntry = entry
    let released = false
    const releaseWaiter = (abortIfLast: boolean, reason?: unknown) => {
      if (released) return
      released = true
      activeEntry.waiters -= 1
      if (abortIfLast && activeEntry.waiters <= 0) {
        if (this.inFlightSessionRequests.get(dedupeKey) === activeEntry) {
          this.inFlightSessionRequests.delete(dedupeKey)
        }
        activeEntry.controller.abort(reason)
      }
    }
    if (!signal) {
      try {
        return await activeEntry.promise
      } finally {
        releaseWaiter(false)
      }
    }
    return await new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        const reason = signal.reason ?? new DOMException('Aborted', 'AbortError')
        releaseWaiter(true, reason)
        reject(reason)
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      activeEntry.promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          releaseWaiter(false)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          releaseWaiter(false)
          reject(error)
        }
      )
    })
  }

  private async fetchAndResolveSession(
    generation: number,
    options: unknown,
    parsedOptions: SessionQueryOptions | undefined,
    cookieAtStart: string | null,
    signal: AbortSignal
  ) {
    if (signedOutLocally(options)) {
      if (generation === this.authGeneration) this.commitDefinitiveRejection()
      return { data: null, error: null }
    }
    const answerRevision = this.sessionAnswerRevision
    const onLateResult = (late: unknown) => {
      let cookie: string | null = null
      try {
        cookie = readSessionTokenFromCookieHeader(getElectronAuthCookieHeader())
      } catch {
        cookie = null
      }
      this.commitLateSession(
        generation,
        answerRevision,
        late,
        readBearerTokenFromInput(options) ?? cookie
      )
    }
    const requestOptions = {
      ...parsedOptions,
      fetchOptions: {
        ...parsedOptions?.fetchOptions,
        signal
      }
    }
    let response: unknown
    try {
      response = await withSessionNetworkTimeout(
        authClient.getSession(requestOptions),
        onLateResult,
        signal
      )
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      // Transport-level failure (offline, hung network, DNS): serve the last
      // resolved session instead of surfacing a timeout to every consumer.
      // Definitive "no session" answers flow through below and clear the
      // cache, so sign-out semantics are unchanged.
      const cached = this.lastResolvedSessionResponse
      if (generation === this.authGeneration && cached !== null) {
        console.warn('[Auth] getSession network failure; serving last resolved session', error)
        return cached
      }
      throw error
    }
    signal.throwIfAborted()
    const cookieToken = readSessionTokenFromCookieHeader(getElectronAuthCookieHeader())
    const existingAuthorization = parsedOptions?.fetchOptions?.headers?.Authorization
    if (hasResolvedSession(response)) {
      // Remember whatever token resolved this session (response > cookie >
      // the bearer the caller supplied) so CLI bootstrap can reuse it.
      const sessionToken =
        !existingAuthorization || existingAuthorization === `Bearer ${cookieToken}`
          ? cookieToken
          : null
      if (generation !== this.authGeneration) {
        return withSessionTokenInResponse(response, sessionToken)
      }
      return this.commitResolvedSession(
        response,
        sessionToken,
        readSessionTokenFromResponse(response) ?? readBearerTokenFromInput(options) ?? cookieToken,
        // Only a live, cookie-only response for an unchanged cookie can be
        // reused. Offline, late, and renderer bearer answers never qualify.
        !existingAuthorization && cookieAtStart && cookieToken === cookieAtStart
          ? cookieAtStart
          : undefined
      )
    }

    if (!cookieToken || existingAuthorization === `Bearer ${cookieToken}`) {
      if (generation === this.authGeneration && isDefinitiveUnauthenticatedResponse(response)) {
        this.commitDefinitiveRejection()
      }
      return response
    }

    const fallbackAnswerRevision = this.sessionAnswerRevision
    try {
      const fallbackResponse = await withSessionNetworkTimeout(
        authClient.getSession({
          fetchOptions: {
            headers: {
              Authorization: `Bearer ${cookieToken}`
            },
            signal
          }
        }),
        (late) => this.commitLateSession(generation, fallbackAnswerRevision, late, cookieToken),
        signal
      )
      if (hasResolvedSession(fallbackResponse)) {
        if (generation !== this.authGeneration) {
          return withSessionTokenInResponse(fallbackResponse, cookieToken)
        }
        return this.commitResolvedSession(fallbackResponse, cookieToken, cookieToken)
      }
      // The supplied bearer may be stale while the durable cookie is still
      // valid. A failed cookie check must retain its own result: returning the
      // first 401 would turn a 5xx/network outage into confirmed sign-out.
      // Conversely, rejection of the cookie cannot settle a transient failure
      // of the supplied bearer. Both credentials must be definitively rejected.
      const unresolvedResponse = isDefinitiveUnauthenticatedResponse(response)
        ? fallbackResponse
        : response
      if (
        generation === this.authGeneration &&
        isDefinitiveUnauthenticatedResponse(unresolvedResponse)
      ) {
        this.commitDefinitiveRejection()
      }
      return unresolvedResponse
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      console.warn('[Auth] Failed to resolve session through cookie bearer fallback', error)
      const cached = this.lastResolvedSessionResponse
      if (generation === this.authGeneration && cached !== null) {
        return cached
      }
      throw error
    }
  }

  async listOrganizations(options?: unknown) {
    if (signedOutLocally(options)) return SIGNED_OUT_RESPONSE
    const sessionToken = await this.getSessionToken(options)
    const response = await authClient.organization.list(withAuthorization({}, sessionToken))
    return sanitizeOrganizationsResponse('electron.main.listOrganizations', response)
  }

  async getActiveOrganization(
    options?: unknown,
    query?: { organizationId?: string; organizationSlug?: string }
  ) {
    if (signedOutLocally(options)) return SIGNED_OUT_RESPONSE
    if (query) {
      const token = await this.getSessionToken(options)
      const response = await authClient.organization.getFullOrganization(
        withAuthorization({ query }, token)
      )
      return sanitizeActiveOrganizationResponse('electron.main.getActiveOrganization', response)
    }
    const sessionToken = await this.getSessionToken(options)
    const activeOrganizationResponse = await authClient.organization.getFullOrganization(
      withAuthorization({}, sessionToken)
    )
    if (hasResponseError(activeOrganizationResponse)) {
      return activeOrganizationResponse
    }

    const decodedActive = decodeBetterAuthActiveOrganization(
      'electron.main.getActiveOrganization',
      unwrapResponseData(activeOrganizationResponse),
      { onDiagnostic: logAuthServiceBoundaryDiagnostic }
    )
    if (!decodedActive.ok) {
      return {
        data: null,
        error: {
          message: decodedActive.error.message,
          code: 'MALFORMED_RESPONSE'
        }
      }
    }
    if (decodedActive.data) {
      return replaceResponseData(activeOrganizationResponse, decodedActive.data)
    }

    const organizationsResponse = await authClient.organization.list(
      withAuthorization({}, sessionToken)
    )
    if (hasResponseError(organizationsResponse)) {
      return organizationsResponse
    }

    const decodedOrganizations = decodeBetterAuthOrganizations(
      'electron.main.getActiveOrganization.list',
      unwrapResponseData(organizationsResponse),
      { onDiagnostic: logAuthServiceBoundaryDiagnostic }
    )
    const firstOrganizationId =
      decodedOrganizations.ok && decodedOrganizations.data && decodedOrganizations.data.length > 0
        ? decodedOrganizations.data[0]!.id
        : null
    if (!firstOrganizationId) {
      return activeOrganizationResponse
    }

    const setActiveResponse = await authClient.organization.setActive(
      withAuthorization(
        {
          organizationId: firstOrganizationId
        },
        sessionToken
      )
    )
    if (hasResponseError(setActiveResponse)) {
      return setActiveResponse
    }

    const refreshedResponse = await authClient.organization.getFullOrganization(
      withAuthorization({}, sessionToken)
    )
    return sanitizeActiveOrganizationResponse(
      'electron.main.getActiveOrganization.afterSetActive',
      refreshedResponse
    )
  }

  async changeEmail(input: unknown) {
    const parsed = parseObjectInput(input, 'changeEmail')
    const newEmail = readRequiredString(parsed, 'newEmail', 'changeEmail')
    const callbackURL = readOptionalString(parsed, 'callbackURL')
    const sessionToken = await this.getSessionToken(input)

    return await authClient.changeEmail({
      newEmail,
      callbackURL,
      ...withAuthorization({}, sessionToken)
    })
  }

  async listAccounts(input?: unknown): Promise<unknown> {
    const sessionToken = await this.getSessionToken(input)
    return await authClient.listAccounts(withAuthorization({}, sessionToken))
  }

  async updateUser(input: unknown): Promise<unknown> {
    const parsed = parseObjectInput(input, 'updateUser')
    const name = readOptionalString(parsed, 'name')
    const image = readOptionalString(parsed, 'image')
    if (!name && !image) {
      throw new Error('updateUser: payload must include "name" or "image"')
    }
    const sessionToken = await this.getSessionToken(input)

    return await authClient.updateUser({
      ...(name ? { name } : {}),
      ...(image ? { image } : {}),
      ...withAuthorization({}, sessionToken)
    })
  }

  async changePassword(input: unknown): Promise<unknown> {
    const parsed = parseObjectInput(input, 'changePassword')
    const currentPassword = readRequiredString(parsed, 'currentPassword', 'changePassword')
    const newPassword = readRequiredString(parsed, 'newPassword', 'changePassword')
    const revokeOtherSessions = readOptionalBoolean(parsed, 'revokeOtherSessions')
    const sessionToken = await this.getSessionToken(input)

    return await authClient.changePassword({
      currentPassword,
      newPassword,
      ...(revokeOtherSessions === undefined ? {} : { revokeOtherSessions }),
      ...withAuthorization({}, sessionToken)
    })
  }

  async requestPasswordReset(input: unknown): Promise<unknown> {
    const parsed = parseObjectInput(input, 'requestPasswordReset')
    const email = readRequiredString(parsed, 'email', 'requestPasswordReset')
    const redirectTo = readOptionalString(parsed, 'redirectTo')

    return await authClient.requestPasswordReset({
      email,
      ...(redirectTo ? { redirectTo } : {})
    })
  }

  /** `signal` cancels the token request itself, so a caller that stops (E2EE quit or a
   * host stop) does not wait on a slow auth server or leave the request running. The
   * session lookup before it is already bounded by its own network timeout. */
  async convexToken(options?: unknown, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const sessionToken = await this.getSessionToken(options, signal)
    signal?.throwIfAborted()
    const request = withAuthorization({}, sessionToken)
    return await authClient.convex.token(
      signal ? { ...request, fetchOptions: { ...request.fetchOptions, signal } } : request
    )
  }

  async crossDomainVerifyOneTimeToken(input: unknown) {
    const parsed = parseObjectInput(input, 'crossDomainVerifyOneTimeToken')
    const token = readRequiredString(parsed, 'token', 'crossDomainVerifyOneTimeToken')
    const maxAttempts = 3

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const response = await authClient.$fetch('/cross-domain/one-time-token/verify', {
          method: 'POST',
          body: { token }
        })
        const sessionToken = readSessionTokenFromResponse(response)
        if (sessionToken) {
          console.info('[Auth] One-time token verified, hydrating session with bearer token')
          await authClient.getSession({
            fetchOptions: {
              headers: {
                Authorization: `Bearer ${sessionToken}`
              }
            }
          })
        } else {
          console.warn('[Auth] One-time token verify succeeded but no session token was returned')
        }
        return response
      } catch (error) {
        const retryable = attempt < maxAttempts && isRetryableNetworkError(error)
        if (!retryable) {
          throw error
        }

        const delayMs = 300 * 2 ** (attempt - 1)
        console.warn(
          `[Auth] crossDomain verify failed (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms`,
          error
        )
        await sleep(delayMs)
      }
    }

    throw new Error('crossDomainVerifyOneTimeToken exhausted retries')
  }

  async organizationGetInvitation(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.getInvitation')
    const query = parseObjectInput(parsed.query, 'organization.getInvitation.query')
    const id = readRequiredString(query, 'id', 'organization.getInvitation')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.getInvitation({
      query: {
        id
      },
      ...withAuthorization({}, sessionToken)
    })
  }

  async organizationAcceptInvitation(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.acceptInvitation')
    const invitationId = readRequiredString(parsed, 'invitationId', 'organization.acceptInvitation')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.acceptInvitation(
      withAuthorization(
        {
          invitationId
        },
        sessionToken
      )
    )
  }

  async organizationListInvitations(input?: unknown) {
    const sessionToken = await this.getSessionToken(input)
    if (input === undefined) {
      return await authClient.organization.listInvitations(withAuthorization({}, sessionToken))
    }

    const parsed = parseObjectInput(input, 'organization.listInvitations')
    const queryValue = parsed.query
    if (!isRecord(queryValue)) {
      return await authClient.organization.listInvitations(withAuthorization({}, sessionToken))
    }
    const organizationId = readOptionalString(queryValue, 'organizationId')
    if (!organizationId) {
      return await authClient.organization.listInvitations(withAuthorization({}, sessionToken))
    }
    return await authClient.organization.listInvitations({
      query: {
        organizationId
      },
      ...withAuthorization({}, sessionToken)
    })
  }

  async organizationInviteMember(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.inviteMember')
    const email = readRequiredString(parsed, 'email', 'organization.inviteMember')
    const role = parseInviteRole(parsed.role)
    const organizationId = readRequiredString(parsed, 'organizationId', 'organization.inviteMember')
    const resend = readOptionalBoolean(parsed, 'resend')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.inviteMember(
      withAuthorization(
        {
          email,
          role,
          organizationId,
          resend
        },
        sessionToken
      )
    )
  }

  async organizationCancelInvitation(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.cancelInvitation')
    const invitationId = readRequiredString(parsed, 'invitationId', 'organization.cancelInvitation')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.cancelInvitation(
      withAuthorization(
        {
          invitationId
        },
        sessionToken
      )
    )
  }

  async organizationRemoveMember(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.removeMember')
    const memberIdOrEmail = readRequiredString(
      parsed,
      'memberIdOrEmail',
      'organization.removeMember'
    )
    const organizationId = readRequiredString(parsed, 'organizationId', 'organization.removeMember')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.removeMember(
      withAuthorization(
        {
          memberIdOrEmail,
          organizationId
        },
        sessionToken
      )
    )
  }

  async organizationUpdateMemberRole(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.updateMemberRole')
    const memberId = readRequiredString(parsed, 'memberId', 'organization.updateMemberRole')
    const role = readRequiredString(parsed, 'role', 'organization.updateMemberRole')
    const organizationId = readRequiredString(
      parsed,
      'organizationId',
      'organization.updateMemberRole'
    )
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.updateMemberRole(
      withAuthorization(
        {
          memberId,
          role,
          organizationId
        },
        sessionToken
      )
    )
  }

  async organizationSetActive(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.setActive')
    const organizationId = readRequiredString(parsed, 'organizationId', 'organization.setActive')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.setActive(
      withAuthorization(
        {
          organizationId
        },
        sessionToken
      )
    )
  }

  async organizationUpdate(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.update')
    const organizationId = readOptionalString(parsed, 'organizationId')
    const dataInput = parseObjectInput(parsed.data, 'organization.update.data')
    const data: Record<string, unknown> = {}

    const name = readOptionalString(dataInput, 'name')
    if (name) {
      data.name = name
    }

    const slug = readOptionalString(dataInput, 'slug')
    if (slug) {
      data.slug = slug
    }

    const logo = readOptionalString(dataInput, 'logo')
    if (logo) {
      data.logo = logo
    }

    if (isRecord(dataInput.metadata)) {
      data.metadata = dataInput.metadata
    }

    if (Object.keys(data).length === 0) {
      throw new Error('organization.update: "data" must include at least one supported field')
    }

    const sessionToken = await this.getSessionToken(input)
    const payload = organizationId ? { organizationId, data } : { data }
    return await authClient.organization.update(withAuthorization(payload, sessionToken))
  }

  async organizationCreate(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.create')
    const name = readRequiredString(parsed, 'name', 'organization.create')
    const slug = readRequiredString(parsed, 'slug', 'organization.create')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.create(
      withAuthorization(
        {
          name,
          slug
        },
        sessionToken
      )
    )
  }

  async organizationDelete(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.delete')
    const organizationId = readRequiredString(parsed, 'organizationId', 'organization.delete')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.delete(
      withAuthorization(
        {
          organizationId
        },
        sessionToken
      )
    )
  }

  async organizationLeave(input: unknown) {
    const parsed = parseObjectInput(input, 'organization.leave')
    const organizationId = readRequiredString(parsed, 'organizationId', 'organization.leave')
    const sessionToken = await this.getSessionToken(input)
    return await authClient.organization.leave(
      withAuthorization(
        {
          organizationId
        },
        sessionToken
      )
    )
  }
}
