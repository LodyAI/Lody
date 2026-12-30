import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  applyLoginStateUpdate,
  projectSafeLoginState,
  resolveAccountActions,
  type CloudAppAccountState,
  type CloudLoginErrorCode,
  type SafeCloudLoginState
} from './cloud-account-state'
import type { Locale } from './i18n'

/**
 * Minimal IPC surface for system-browser sign-in/sign-out and safe login-state
 * projection. Intentionally excludes `getSession`, bearer tokens, and passwords.
 */
export interface CloudAuthBridge {
  startLogin: () => Promise<void>
  cancelLogin: (revision: number) => Promise<void>
  signOut: (revision: number) => Promise<void>
  getLoginState: () => Promise<unknown>
  onLoginState: (listener: (payload: unknown) => void) => () => void
}

export interface CloudAccountProps {
  /** Authoritative account verification state from App Server `nextCloud` status. */
  accountState: CloudAppAccountState
  /** Active locale for EN/ZH labels. */
  locale: Locale
  /** Synchronously clear all cloud titles, bodies, drafts, and pending tickets. */
  onClear: () => void
  /** Reconnect `nextCloud` to rebuild App Server authorization after auth changes. */
  onReconnect: () => void
  /** Optional bridge override for isolated tests; defaults to `window.ipc`. */
  bridge?: CloudAuthBridge
}

const COPY = {
  en: {
    signIn: 'Sign in',
    reauth: 'Re-authenticate',
    signingIn: 'Opening browser…',
    retry: 'Open again',
    cancel: 'Cancel',
    signOut: 'Sign out',
    signingOut: 'Signing out…',
    waiting: 'Waiting for browser…',
    exchanging: 'Completing sign-in…',
    bridgeUnavailable: 'Auth bridge unavailable',
    actionFailed: 'Authentication request failed',
    loginError: {
      browser_open_failed: 'Could not open system browser',
      authorization_expired: 'Sign-in expired — try again',
      exchange_failed: 'Sign-in could not be completed',
      exchange_certificate_failed: 'Certificate check failed during sign-in',
      exchange_rejected: 'Sign-in was rejected',
      exchange_timeout: 'Sign-in timed out',
      secure_storage_unavailable: 'Secure storage unavailable',
      restart_required: 'Restart required to complete sign-in'
    } satisfies Record<CloudLoginErrorCode, string>
  },
  zh: {
    signIn: '登录',
    reauth: '重新认证',
    signingIn: '正在打开浏览器…',
    retry: '重新打开',
    cancel: '取消',
    signOut: '登出',
    signingOut: '正在登出…',
    waiting: '等待浏览器授权…',
    exchanging: '正在完成登录…',
    bridgeUnavailable: '认证桥不可用',
    actionFailed: '认证操作失败',
    loginError: {
      browser_open_failed: '无法打开系统浏览器',
      authorization_expired: '登录已过期，请重试',
      exchange_failed: '无法完成登录',
      exchange_certificate_failed: '登录证书校验失败',
      exchange_rejected: '登录被拒绝',
      exchange_timeout: '登录超时',
      secure_storage_unavailable: '安全存储不可用',
      restart_required: '需要重启以完成登录'
    } satisfies Record<CloudLoginErrorCode, string>
  }
} as const

function defaultAuthBridge(): CloudAuthBridge | null {
  const ipc = typeof window === 'undefined' ? undefined : window.ipc
  if (!ipc || typeof ipc.invoke !== 'function' || typeof ipc.on !== 'function') return null
  return {
    startLogin: async () => {
      await ipc.invoke('auth.startLogin')
    },
    cancelLogin: async (revision) => {
      await ipc.invoke('auth.cancelLogin', revision)
    },
    signOut: async (revision) => {
      await ipc.invoke('auth.signOut', revision)
    },
    getLoginState: () => ipc.invoke('auth.getLoginState'),
    onLoginState: (listener) => ipc.on('auth.loginState', listener)
  }
}

export function CloudAccount({
  accountState,
  locale,
  onClear,
  onReconnect,
  bridge
}: CloudAccountProps) {
  const text = useMemo(() => COPY[locale], [locale])
  const authBridge = useMemo(() => bridge ?? defaultAuthBridge(), [bridge])

  const mountedRef = useRef(true)
  const opGenRef = useRef(0)
  const loginStateRef = useRef<SafeCloudLoginState | null>(null)
  const callbacksRef = useRef({ onClear, onReconnect })
  useEffect(() => {
    callbacksRef.current = { onClear, onReconnect }
  }, [onClear, onReconnect])

  const [loginState, setLoginState] = useState<SafeCloudLoginState | null>(null)
  const [busy, setBusy] = useState<'signIn' | 'signOut' | 'cancel' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const handleIncoming = useCallback((raw: unknown) => {
    if (!mountedRef.current) return
    const projected = projectSafeLoginState(raw)
    if (!projected) return
    const result = applyLoginStateUpdate(loginStateRef.current, projected)
    if (!result.accepted) return
    loginStateRef.current = result.next
    setLoginState(result.next)
    if (result.next && result.next.phase !== 'error') {
      setActionError(null)
    }
    if (result.shouldClear) {
      callbacksRef.current.onClear()
    }
    if (result.shouldReconnect) {
      callbacksRef.current.onReconnect()
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    if (!authBridge)
      return () => {
        mountedRef.current = false
        opGenRef.current += 1
      }
    let cancelled = false
    let unsubscribe: (() => void) | undefined
    try {
      unsubscribe = authBridge.onLoginState((payload) => {
        if (!cancelled) handleIncoming(payload)
      })
    } catch {
      setActionError(text.bridgeUnavailable)
    }
    void authBridge
      .getLoginState()
      .then((raw) => {
        if (!cancelled) handleIncoming(raw)
      })
      .catch(() => {
        if (!cancelled) setActionError(text.actionFailed)
      })
    return () => {
      cancelled = true
      mountedRef.current = false
      opGenRef.current += 1
      unsubscribe?.()
    }
  }, [authBridge, handleIncoming, text.actionFailed, text.bridgeUnavailable])

  const handleStartLogin = useCallback(async () => {
    if (!authBridge || busy !== null) {
      if (!authBridge) setActionError(text.bridgeUnavailable)
      return
    }
    const gen = ++opGenRef.current
    setActionError(null)
    setBusy('signIn')
    // Synchronously wipe previous cloud content before initiating login / account switch.
    callbacksRef.current.onClear()
    try {
      await authBridge.startLogin()
    } catch {
      if (!mountedRef.current || opGenRef.current !== gen) return
      setActionError(text.actionFailed)
      const phase = loginStateRef.current?.phase
      if (phase !== 'waiting' && phase !== 'exchanging') callbacksRef.current.onReconnect()
    } finally {
      if (mountedRef.current && opGenRef.current === gen) setBusy(null)
    }
  }, [authBridge, busy, text.actionFailed, text.bridgeUnavailable])

  const handleCancel = useCallback(async () => {
    if (
      !authBridge ||
      loginState?.phase !== 'waiting' ||
      loginState.revision !== loginStateRef.current?.revision
    )
      return
    const gen = ++opGenRef.current
    setBusy('cancel')
    try {
      await authBridge.cancelLogin(loginState.revision)
    } catch {
      if (
        mountedRef.current &&
        opGenRef.current === gen &&
        loginStateRef.current?.phase === 'waiting'
      ) {
        setActionError(text.actionFailed)
      }
    } finally {
      if (mountedRef.current && opGenRef.current === gen) {
        setBusy(null)
        void authBridge
          .getLoginState()
          .then(handleIncoming)
          .catch(() => {})
      }
    }
  }, [authBridge, handleIncoming, loginState, text.actionFailed])

  const handleSignOut = useCallback(async () => {
    if (!authBridge || busy !== null) {
      if (!authBridge) setActionError(text.bridgeUnavailable)
      return
    }
    const revision = loginState?.revision
    if (revision === undefined || revision !== loginStateRef.current?.revision) return
    const gen = ++opGenRef.current
    setActionError(null)
    setBusy('signOut')
    // Synchronously wipe previous cloud content before calling signOut.
    callbacksRef.current.onClear()
    try {
      await authBridge.signOut(revision)
    } catch {
      if (!mountedRef.current || opGenRef.current !== gen) return
      setActionError(text.actionFailed)
    } finally {
      if (mountedRef.current && opGenRef.current === gen) {
        setBusy(null)
        callbacksRef.current.onReconnect()
      }
    }
  }, [authBridge, busy, loginState, text.actionFailed, text.bridgeUnavailable])

  const actions = resolveAccountActions(accountState, loginState?.phase ?? null, busy)
  const phaseLabel =
    loginState?.phase === 'waiting'
      ? text.waiting
      : loginState?.phase === 'exchanging'
        ? text.exchanging
        : null
  const errorMessage = actionError ?? (loginState?.error ? text.loginError[loginState.error] : null)

  return (
    <div
      className="nxc-detail-actions"
      data-testid="next-cloud-account"
      data-account-state={accountState ?? 'unknown'}
      data-login-phase={loginState?.phase ?? 'unknown'}
    >
      {phaseLabel ? <span className="nxc-status-note">{phaseLabel}</span> : null}
      {errorMessage ? (
        <span className="nxc-badge" data-tone="error" role="alert">
          {errorMessage}
        </span>
      ) : null}
      {loginState?.phase === 'waiting' ? (
        <button
          type="button"
          className="nxc-btn"
          data-testid="next-cloud-cancel-login"
          disabled={busy === 'cancel' || busy === 'signOut'}
          onClick={() => void handleCancel()}
        >
          {text.cancel}
        </button>
      ) : null}
      {actions.showSignOut ? (
        <button
          type="button"
          className="nxc-btn"
          data-testid="next-cloud-sign-out"
          disabled={actions.disabled || !loginState}
          onClick={() => void handleSignOut()}
        >
          {busy === 'signOut' ? text.signingOut : text.signOut}
        </button>
      ) : (
        <button
          type="button"
          className="nxc-btn nxc-btn-primary"
          data-testid="next-cloud-sign-in"
          disabled={actions.disabled}
          onClick={() => void handleStartLogin()}
        >
          {busy === 'signIn'
            ? text.signingIn
            : loginState?.phase === 'waiting'
              ? text.retry
              : accountState === 'unverified'
                ? text.reauth
                : text.signIn}
        </button>
      )}
    </div>
  )
}
