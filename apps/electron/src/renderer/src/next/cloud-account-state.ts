/**
 * Pure, dependency-free safe projection and state-transition helpers for
 * Desktop Next cloud login/sign-out (`auth.getLoginState` / `auth.loginState`).
 * Never retains `session`, `attemptId`, `errorDetail`, tokens, or URLs.
 */

export type CloudLoginPhase = 'idle' | 'waiting' | 'exchanging' | 'authenticated' | 'error'

export type CloudLoginErrorCode =
  | 'browser_open_failed'
  | 'authorization_expired'
  | 'exchange_failed'
  | 'exchange_certificate_failed'
  | 'exchange_rejected'
  | 'exchange_timeout'
  | 'secure_storage_unavailable'
  | 'restart_required'

const LOGIN_PHASES = new Set<CloudLoginPhase>([
  'idle',
  'waiting',
  'exchanging',
  'authenticated',
  'error'
])

const LOGIN_ERRORS = new Set<CloudLoginErrorCode>([
  'browser_open_failed',
  'authorization_expired',
  'exchange_failed',
  'exchange_certificate_failed',
  'exchange_rejected',
  'exchange_timeout',
  'secure_storage_unavailable',
  'restart_required'
])

export type SafeCloudLoginState = {
  revision: number
  phase: CloudLoginPhase
  error: CloudLoginErrorCode | null
}

export type CloudAppAccountState = 'verified' | 'signedOut' | 'unverified' | null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Projects an IPC `ElectronLoginState` payload down to `{ revision, phase, error }`.
 * Drops `session`, `attemptId`, `errorDetail`, and any unknown properties.
 */
export function projectSafeLoginState(raw: unknown): SafeCloudLoginState | null {
  if (!isRecord(raw)) return null
  if (typeof raw.revision !== 'number' || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    return null
  }
  if (typeof raw.phase !== 'string' || !LOGIN_PHASES.has(raw.phase as CloudLoginPhase)) {
    return null
  }
  let error: CloudLoginErrorCode | null = null
  if (raw.error !== null && raw.error !== undefined) {
    if (typeof raw.error !== 'string' || !LOGIN_ERRORS.has(raw.error as CloudLoginErrorCode)) {
      error = 'exchange_failed'
    } else {
      error = raw.error as CloudLoginErrorCode
    }
  }
  return {
    revision: raw.revision,
    phase: raw.phase as CloudLoginPhase,
    error
  }
}

export type LoginTransition = {
  accepted: boolean
  next: SafeCloudLoginState | null
  shouldClear: boolean
  shouldReconnect: boolean
}

/**
 * Applies a projected login state update monotonically by `revision`.
 * Late replies with an older revision are ignored so they can never roll back
 * a newer pushed `auth.loginState` event.
 */
export function applyLoginStateUpdate(
  current: SafeCloudLoginState | null,
  incoming: SafeCloudLoginState
): LoginTransition {
  if (current && incoming.revision <= current.revision) {
    return { accepted: false, next: current, shouldClear: false, shouldReconnect: false }
  }
  // A waiting/exchanging attempt in any window retires the previous owner.
  // Mounting another window while it is pending must obey the same fence.
  const pending = incoming.phase === 'waiting' || incoming.phase === 'exchanging'
  return {
    accepted: true,
    next: incoming,
    shouldClear:
      pending || (current?.phase === 'authenticated' && incoming.phase !== 'authenticated'),
    shouldReconnect: !pending && current !== null && incoming.phase !== current.phase
  }
}

/**
 * Action visibility strictly follows App Server `account === 'verified'`.
 * Renderer login phase alone never enables Sign out or hides re-authentication.
 */
export function resolveAccountActions(
  accountState: CloudAppAccountState,
  loginPhase: CloudLoginPhase | null,
  busy: 'signIn' | 'signOut' | 'cancel' | null
): { showSignOut: boolean; showSignIn: boolean; authPending: boolean; disabled: boolean } {
  const showSignOut = accountState === 'verified'
  const authPending = loginPhase === 'waiting' || loginPhase === 'exchanging'
  return {
    showSignOut,
    showSignIn: !showSignOut,
    authPending,
    disabled: busy !== null || loginPhase === 'exchanging'
  }
}
