import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  cancelCloudPairing,
  canCheckOrCancelPairing,
  checkCloudPairing,
  classifyPairingError,
  inspectCloudPairing,
  startCloudPairing,
  type CloudPairingCall,
  type CloudPairingErrorCode,
  type CloudPairingResult,
  type CloudPairingState
} from './cloud-pairing-api'
import type { Locale } from './i18n'

export interface CloudPairingProps {
  /** Target encrypted workspace ID from the verified `nextCloud` directory. */
  workspaceId: string
  /** Open trusted personal-device `encryptedOpen` scope ID; omit on an unpaired device. */
  scopeId?: string
  /** Transport wrapper that dispatches a single `nextCloud` pairing request. */
  call: CloudPairingCall
  /** Active locale for EN/ZH labels. */
  locale: Locale
  /** Invoked once after an unpaired pairing attempt transitions to `joined`. */
  onJoined: () => void
}

const COPY = {
  en: {
    start: 'Pair this device',
    starting: 'Waiting for trusted host…',
    check: 'Check status',
    checking: 'Checking…',
    cancel: 'Cancel pairing',
    cancelling: 'Cancelling…',
    inspect: 'Confirm another device',
    inspecting: 'Confirming in host…',
    hostHintUnpaired: 'Pairing details are shown only by the trusted host.',
    hostHintPaired: 'Scan and confirmation run only in the trusted host.',
    expiresAt: (time: string) => `Expires around ${time}`,
    state: {
      waiting: 'Waiting for confirmation',
      joined: 'Device paired — re-verifying access',
      approved: 'Pairing approved',
      declined: 'Pairing declined',
      withdrawn: 'Pairing request withdrawn',
      expired: 'Pairing request expired',
      cancelled: 'Cancelled locally — remote withdrawal is not guaranteed',
      unknown: 'Pairing status unknown — check status to confirm'
    } satisfies Record<CloudPairingState, string>,
    error: {
      timeout: 'Request timed out — check status before retrying',
      unauthorized: 'Sign in required before pairing',
      unconfirmed: 'Pairing status could not be confirmed',
      busy: 'Another pairing action is already active',
      stale: 'Pairing attempt is no longer valid',
      closed: 'Workspace pairing scope is closed',
      unsupported: 'Device pairing is unavailable for this target',
      invalidRequest: 'Pairing request could not be sent',
      unknown: 'Pairing request failed'
    } satisfies Record<CloudPairingErrorCode, string>
  },
  zh: {
    start: '配对此设备',
    starting: '等待受信宿主完成展示…',
    check: '查询状态',
    checking: '查询中…',
    cancel: '取消配对',
    cancelling: '取消中…',
    inspect: '确认其他设备',
    inspecting: '等待受信宿主确认…',
    hostHintUnpaired: '配对信息仅由受信宿主展示。',
    hostHintPaired: '扫码与确认仅在受信宿主内完成。',
    expiresAt: (time: string) => `预计 ${time} 过期`,
    state: {
      waiting: '等待确认',
      joined: '已配对，正在复核权限',
      approved: '已批准配对',
      declined: '已拒绝配对',
      withdrawn: '配对请求已撤回',
      expired: '配对请求已过期',
      cancelled: '已在本地取消（不保证远端已撤回）',
      unknown: '配对状态未知，请点击查询状态确认'
    } satisfies Record<CloudPairingState, string>,
    error: {
      timeout: '请求超时，请先查询状态再决定是否重试',
      unauthorized: '请先登录后再进行配对',
      unconfirmed: '无法确认配对结果',
      busy: '已有进行中的配对操作',
      stale: '当前配对尝试已失效',
      closed: '配对作用域已关闭',
      unsupported: '当前目标不支持设备配对',
      invalidRequest: '配对请求参数无效',
      unknown: '配对请求失败'
    } satisfies Record<CloudPairingErrorCode, string>
  }
} as const

function stateTone(state: CloudPairingState): 'ok' | 'warn' | 'error' | undefined {
  if (state === 'joined' || state === 'approved') return 'ok'
  if (state === 'waiting' || state === 'unknown' || state === 'cancelled') return 'warn'
  if (state === 'declined' || state === 'withdrawn' || state === 'expired') return 'error'
  return undefined
}

function formatExpiry(expiresAt: number, locale: Locale): string | null {
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null
  try {
    return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(expiresAt))
  } catch {
    return null
  }
}

export function CloudPairing({ workspaceId, scopeId, call, locale, onJoined }: CloudPairingProps) {
  const text = useMemo(() => COPY[locale], [locale])
  const paired = typeof scopeId === 'string' && scopeId.length > 0

  const genRef = useRef(0)
  const joinedKeyRef = useRef<string | null>(null)
  const onJoinedRef = useRef(onJoined)
  useEffect(() => {
    onJoinedRef.current = onJoined
  }, [onJoined])

  const [result, setResult] = useState<CloudPairingResult | null>(null)
  const [busy, setBusy] = useState<'start' | 'check' | 'cancel' | 'inspect' | null>(null)
  const [errorCode, setErrorCode] = useState<CloudPairingErrorCode | null>(null)

  // Clear all state whenever the target workspace or device scope changes.
  useEffect(() => {
    genRef.current += 1
    joinedKeyRef.current = null
    setResult(null)
    setBusy(null)
    setErrorCode(null)
    return () => {
      genRef.current += 1
    }
  }, [workspaceId, scopeId])

  const applyResult = useCallback(
    (next: CloudPairingResult, gen: number, notifyJoined: boolean) => {
      if (genRef.current !== gen || next.workspaceId !== workspaceId) return
      setResult(next)
      setErrorCode(null)
      if (notifyJoined && next.state === 'joined') {
        const key = `${next.workspaceId}\0${next.attemptId}`
        if (joinedKeyRef.current !== key) {
          joinedKeyRef.current = key
          onJoinedRef.current()
        }
      }
    },
    [workspaceId]
  )

  const handleStart = useCallback(async () => {
    if (paired || busy !== null) return
    const gen = ++genRef.current
    setBusy('start')
    setErrorCode(null)
    try {
      const next = await startCloudPairing(call, workspaceId)
      applyResult(next, gen, true)
    } catch (error) {
      if (genRef.current === gen) setErrorCode(classifyPairingError(error))
    } finally {
      if (genRef.current === gen) setBusy(null)
    }
  }, [applyResult, busy, call, paired, workspaceId])

  const handleCheck = useCallback(async () => {
    if (paired || busy !== null || !result || !canCheckOrCancelPairing(result)) return
    const gen = genRef.current
    const attemptId = result.attemptId
    setBusy('check')
    setErrorCode(null)
    try {
      const next = await checkCloudPairing(call, workspaceId, attemptId)
      applyResult(next, gen, true)
    } catch (error) {
      if (genRef.current === gen) setErrorCode(classifyPairingError(error))
    } finally {
      if (genRef.current === gen) setBusy(null)
    }
  }, [applyResult, busy, call, paired, result, workspaceId])

  const handleCancel = useCallback(async () => {
    if (paired || busy !== null || !result || !canCheckOrCancelPairing(result)) return
    const gen = genRef.current
    const attemptId = result.attemptId
    setBusy('cancel')
    setErrorCode(null)
    try {
      const next = await cancelCloudPairing(call, workspaceId, attemptId)
      applyResult(next, gen, true)
    } catch (error) {
      if (genRef.current === gen) setErrorCode(classifyPairingError(error))
    } finally {
      if (genRef.current === gen) setBusy(null)
    }
  }, [applyResult, busy, call, paired, result, workspaceId])

  const handleInspect = useCallback(async () => {
    if (!paired || scopeId === undefined || busy !== null) return
    const gen = ++genRef.current
    setBusy('inspect')
    setErrorCode(null)
    try {
      const next = await inspectCloudPairing(call, workspaceId, scopeId)
      applyResult(next, gen, false)
    } catch (error) {
      if (genRef.current === gen) setErrorCode(classifyPairingError(error))
    } finally {
      if (genRef.current === gen) setBusy(null)
    }
  }, [applyResult, busy, call, paired, scopeId, workspaceId])

  const activeUnpaired = !paired && canCheckOrCancelPairing(result)
  const expiryLabel =
    result && result.state === 'waiting' ? formatExpiry(result.expiresAt, locale) : null

  return (
    <div
      className="nxc-detail-actions"
      data-testid="next-cloud-pairing"
      data-workspace-id={workspaceId}
      data-mode={paired ? 'paired' : 'unpaired'}
      data-state={result?.state ?? 'idle'}
      data-busy={busy ?? undefined}
      data-error={errorCode ?? undefined}
    >
      <span className="nxc-status-note">
        {paired ? text.hostHintPaired : text.hostHintUnpaired}
      </span>
      {result ? (
        <span
          className="nxc-badge"
          data-tone={stateTone(result.state)}
          data-testid="next-cloud-pair-status"
        >
          {text.state[result.state]}
        </span>
      ) : null}
      {expiryLabel ? <span className="nxc-status-note">{text.expiresAt(expiryLabel)}</span> : null}
      {errorCode ? (
        <span
          className="nxc-badge"
          data-tone="error"
          role="alert"
          data-testid="next-cloud-pair-error"
          data-error={errorCode}
        >
          {text.error[errorCode]}
        </span>
      ) : null}
      {paired ? (
        <button
          type="button"
          className="nxc-btn nxc-btn-primary"
          data-testid="next-cloud-pair-inspect"
          disabled={busy !== null}
          onClick={() => void handleInspect()}
        >
          {busy === 'inspect' ? text.inspecting : text.inspect}
        </button>
      ) : activeUnpaired ? (
        <>
          <button
            type="button"
            className="nxc-btn"
            data-testid="next-cloud-pair-check"
            disabled={busy !== null}
            onClick={() => void handleCheck()}
          >
            {busy === 'check' ? text.checking : text.check}
          </button>
          <button
            type="button"
            className="nxc-btn"
            data-testid="next-cloud-pair-cancel"
            disabled={busy !== null}
            onClick={() => void handleCancel()}
          >
            {busy === 'cancel' ? text.cancelling : text.cancel}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="nxc-btn nxc-btn-primary"
          data-testid="next-cloud-pair-start"
          disabled={busy !== null}
          onClick={() => void handleStart()}
        >
          {busy === 'start' ? text.starting : text.start}
        </button>
      )}
    </div>
  )
}
