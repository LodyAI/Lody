import {
  StrictMode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { METHOD_CLIENT_EXECUTE } from '@lody/shared/app-server-wire'
import { AppServerBridgeClient, BridgePortClosedError } from '../app-server-bridge-client'
import {
  CLOUD_HISTORY_BYTES,
  CLOUD_HISTORY_LIMIT,
  CLOUD_LIST_LIMIT,
  CLOUD_SESSION_LIMIT,
  cloudApi,
  createCloudRequestGuard,
  isRevocationError,
  normalizeCloudError,
  shouldRetainTicketsOnStale,
  type CloudAccountStatus,
  type CloudApi,
  type CloudEncryptedState,
  type CloudEncryptedStatus,
  type CloudErrorCode,
  type CloudHistoryAt,
  type CloudHistoryPage,
  type CloudRequest,
  type CloudSessionItem,
  type CloudWorkspaceItem,
  type CloudWorkspaceStatus
} from './cloud-api'
import {
  applyBoundedListPage,
  canLoadNextBoundedListPage,
  canLoadPreviousBoundedListPage,
  canResetBoundedListPage,
  consumePageCursor,
  emptyBoundedListPage,
  invalidateBoundedListCursors,
  validateHistoryStep,
  type BoundedListPage
} from './cloud-list-paging'
import { CloudAccount } from './CloudAccount'
import { CloudAccountDetails } from './CloudAccountDetails'
import { CloudComposer } from './CloudComposer'
import { CloudCreate } from './CloudCreate'
import { CloudPairing } from './CloudPairing'
import { subscribeWindowVisibility } from './window-visibility'
import {
  CLOUD_PAIR_CANCEL_TIMEOUT_MS,
  CLOUD_PAIR_CHECK_TIMEOUT_MS,
  CLOUD_PAIR_INTERACTIVE_TIMEOUT_MS
} from './cloud-pairing-api'
import {
  applyCreateTicketOutcome,
  demoteSubmittingCloudCreate,
  type CloudCreateRequest,
  type CloudCreateTicket,
  type CloudPendingCreate
} from './cloud-create-api'
import {
  applyTicketOutcome,
  classifyHistoryError,
  demoteSubmittingPending,
  type CloudInputReceiptState,
  type CloudPendingSubmission,
  type CloudSendRequest
} from './cloud-send-api'
import './styles.css'
import './cloud.css'
import { detectLocale, type Locale } from './i18n'

type LinkPhase = 'connecting' | 'connected' | 'disconnected' | 'revoked'

export type CloudScopedCall = <T>(
  payload: CloudSendRequest | CloudCreateRequest | CloudRequest
) => Promise<T>

const PAIRING_OPS = new Set(['pairStart', 'pairCheck', 'pairCancel', 'pairInspect'])
const ACCOUNT_OPS = new Set(['accountProfile', 'accountEntitlement', 'accountUsage'])

function composerStorageKey(workspaceId: string, sessionId: string, encrypted: boolean): string {
  return `${encrypted ? 'encrypted' : 'plain'}\0${workspaceId}\0${sessionId}`
}

export interface CloudConnection {
  api: CloudApi
  send?: CloudScopedCall
  dispose: () => void
}

const COPY = {
  en: {
    title: 'Cloud workspaces',
    readOnly: 'Read-only list',
    hostGated: 'Host-gated',
    connecting: 'Connecting…',
    connected: 'Connected',
    disconnected: 'Disconnected',
    revoked: 'Session revoked',
    reconnect: 'Reconnect',
    refresh: 'Refresh',
    loadDir: 'Load workspaces',
    workspaces: 'Workspaces',
    sessions: 'Sessions',
    loadMore: 'Load more',
    firstPage: 'First page',
    prevPage: 'Previous',
    truncatedList: 'Page capped — refresh to reload',
    stalledList: 'Page out of sync — use First page or Refresh',
    loading: 'Loading…',
    emptyDir: 'No workspaces available',
    emptySessions: 'No sessions in this workspace',
    selectWorkspace: 'Select a workspace to verify access',
    signedOut: 'Signed out. Sign in on this host to view cloud workspaces.',
    unverifiedAccount: 'Account could not be verified.',
    directoryReady: 'Directory ready',
    directoryExpired: 'Directory expired — refresh required',
    directoryChecking: 'Checking directory…',
    directoryUnavailable: 'Directory unavailable',
    directoryIdle: 'Directory idle',
    encrypted: 'Encrypted workspace',
    encryptedBadge: 'Encrypted',
    encryptedStateLabel: {
      locked: 'Locked on this device',
      ready: 'Ready on this device (read-only)',
      keysPending: 'Keys pending — complete trusted key delivery',
      missingBinding: 'Missing device binding — pair or recover first',
      upgradeRequired: 'Upgrade required to read this workspace',
      accessLost: 'Access lost on this device',
      unavailable: 'Encrypted workspace unavailable'
    } satisfies Record<CloudEncryptedState, string>,
    checkEncryptedStatus: 'Check status',
    openEncrypted: 'Open read-only',
    receiveEncryptedKeys: 'Retry key delivery',
    receivingEncryptedKeys: 'Receiving…',
    keysStillPending: 'Keys are still pending; no automatic retry.',
    newConversation: 'New',
    newWindow: 'New window',
    windowFailed: 'Could not open a new window.',
    closeCreate: 'Hide',
    pendingCreateHint: 'Pending creation receipt — open sessions to verify, do not resend.',
    historyUnavailable: 'History unavailable in this view',
    modeUnverified: 'Unverified mode',
    checkAccess: 'Verify access',
    checkingAccess: 'Verifying…',
    openSessions: 'View sessions',
    closeSessions: 'Close view',
    authorized: 'Authorized',
    unauthorized: 'Not authorized',
    reasonLabel: {
      checkRequired: 'Access check required',
      refreshRequired: 'Refresh directory first',
      readOnly: 'Session view open (text send gated by host)',
      detached: 'Ready to open',
      modeUnverified: 'Security mode unverified',
      encrypted: 'Encrypted — unavailable',
      membershipUnverified: 'Membership unverified',
      unconfirmed: 'Access unconfirmed'
    },
    errPrefix: 'Error',
    bridgeUnavailable: 'Desktop bridge unavailable',
    reconnectedHint: 'Reconnected. Refresh explicitly to reload directory.',
    history: 'History',
    closeHistory: 'Close history',
    older: 'Older',
    newer: 'Newer',
    continueOlder: 'Continue to older messages',
    continueNewer: 'Continue to newer messages',
    latest: 'Latest',
    noMessages: 'No messages yet',
    partialEmpty: 'Empty slice — continue paging',
    partialEnded: 'Partial snapshot — no more pages available',
    selectSession: 'Select a session to read history',
    messageUnavailable: 'Message unavailable',
    truncated: 'Truncated',
    roleUser: 'You',
    roleAssistant: 'Assistant',
    roleSystem: 'System'
  },
  zh: {
    title: '云端工作区',
    readOnly: '只读列表',
    hostGated: '主机鉴权',
    connecting: '连接中…',
    connected: '已连接',
    disconnected: '已断开',
    revoked: '会话已撤销',
    reconnect: '重连',
    refresh: '刷新',
    loadDir: '加载工作区',
    workspaces: '工作区',
    sessions: '会话',
    loadMore: '加载更多',
    firstPage: '首屏',
    prevPage: '上一页',
    truncatedList: '当前页已截断，请刷新重试',
    stalledList: '分页状态已失效，请回首屏或刷新',
    loading: '加载中…',
    emptyDir: '暂无可用工作区',
    emptySessions: '当前工作区无会话',
    selectWorkspace: '选择工作区以核验权限',
    signedOut: '未登录，请先在本机登录以查看云端工作区。',
    unverifiedAccount: '当前账号无法核验。',
    directoryReady: '目录已就绪',
    directoryExpired: '目录已过期，请刷新',
    directoryChecking: '目录核验中…',
    directoryUnavailable: '目录不可用',
    directoryIdle: '目录未加载',
    encrypted: '加密工作区',
    encryptedBadge: '加密',
    encryptedStateLabel: {
      locked: '本机当前已锁定',
      ready: '本机已就绪（只读）',
      keysPending: '密钥待同步，请完成可信密钥投递',
      missingBinding: '缺少设备绑定，请先配对或恢复',
      upgradeRequired: '需升级后方可读取',
      accessLost: '本机已失去访问权限',
      unavailable: '加密工作区暂不可用'
    } satisfies Record<CloudEncryptedState, string>,
    checkEncryptedStatus: '刷新状态',
    openEncrypted: '只读打开',
    receiveEncryptedKeys: '重新收钥',
    receivingEncryptedKeys: '收钥中…',
    keysStillPending: '密钥仍待同步，未自动重试。',
    newConversation: '新建',
    newWindow: '新窗口',
    windowFailed: '无法打开新窗口。',
    closeCreate: '收起',
    pendingCreateHint: '存在待查证的创建票据，请打开会话核实回执，勿重发。',
    historyUnavailable: '当前视图暂不支持读取历史',
    modeUnverified: '模式未核验',
    checkAccess: '核验权限',
    checkingAccess: '核验中…',
    openSessions: '查看会话',
    closeSessions: '关闭视图',
    authorized: '已授权',
    unauthorized: '未授权',
    reasonLabel: {
      checkRequired: '需核验成员权限',
      refreshRequired: '请先刷新目录',
      readOnly: '会话视图已打开（纯文本发送由主机鉴权）',
      detached: '可打开会话视图',
      modeUnverified: '安全模式未核验',
      encrypted: '加密工作区不可用',
      membershipUnverified: '成员状态未核验',
      unconfirmed: '权限未确认'
    },
    errPrefix: '错误',
    bridgeUnavailable: '桌面桥不可用',
    reconnectedHint: '已重连，请手动刷新加载目录。',
    history: '历史',
    closeHistory: '关闭历史',
    older: '更早',
    newer: '较新',
    continueOlder: '继续加载更早消息',
    continueNewer: '继续加载较新消息',
    latest: '最新',
    noMessages: '暂无消息',
    partialEmpty: '当前分片为空，可继续翻页',
    partialEnded: '当前仅返回部分分片，暂无更多分页',
    selectSession: '选择会话以查看历史',
    messageUnavailable: '消息不可用',
    truncated: '已截断',
    roleUser: '你',
    roleAssistant: '助手',
    roleSystem: '系统'
  }
} as const

/**
 * Isolated `AppServerBridgeClient` transport scoped strictly to `nextCloud`.
 * Releases its server-side scopes immediately on dispose, fence update, or error.
 */
export async function connectCloud(
  onDisconnect: (reason: 'lost' | 'revoked') => void
): Promise<CloudConnection> {
  const ipc = window.ipc
  const acquire = ipc?.acquireBridgePort
  if (!acquire) throw new Error('unavailable')
  const bridge = new AppServerBridgeClient({ defaultRequestTimeoutMs: 15000 })
  let closed = false
  let ready = false
  let cancelPending: ((error: Error) => void) | undefined

  function dispose() {
    if (closed) return
    closed = true
    const cancel = cancelPending
    cancelPending = undefined
    cancel?.(new BridgePortClosedError('closed'))
    bridge.close()
  }

  function disconnect(reason?: unknown) {
    if (closed) return
    dispose()
    if (ready) onDisconnect(reason === 'revoked' ? 'revoked' : 'lost')
  }

  async function call<T>(payload: CloudRequest | CloudCreateRequest): Promise<T> {
    if (closed) throw new Error('closed')
    const timeoutMs =
      payload.op === 'pairStart' || payload.op === 'pairInspect'
        ? CLOUD_PAIR_INTERACTIVE_TIMEOUT_MS
        : payload.op === 'pairCheck'
          ? CLOUD_PAIR_CHECK_TIMEOUT_MS
          : payload.op === 'pairCancel'
            ? CLOUD_PAIR_CANCEL_TIMEOUT_MS
            : undefined
    let result: { reply: { data: { value: T; error?: string } } }
    try {
      result = await bridge.request<{ reply: { data: { value: T; error?: string } } }>(
        METHOD_CLIENT_EXECUTE,
        {
          command: {
            domain: 'extended',
            namespace: 'desktopWorkspace',
            schema_version: 1,
            action: 'nextCloud',
            payload
          }
        },
        timeoutMs
      )
    } catch (error) {
      if (error instanceof BridgePortClosedError) disconnect()
      throw error instanceof Error ? error : new Error(String(error))
    }
    if (closed) throw new Error('closed')
    const data = result.reply.data
    if (data.error) {
      // Replacing one observation cancels its wait with 'closed'. Only a
      // transport event or an active scope can retire this window.
      throw new Error(normalizeCloudError(data.error))
    }
    return data.value
  }

  try {
    bridge.onFenceUpdated(() => disconnect('revoked'))
    bridge.onError(() => disconnect('lost'))
    bridge.enablePortReissue(ipc.subscribeBridgePortReissue)
    await bridge.connect(acquire, 8000)
    await new Promise<void>((resolve, reject) => {
      let started = false
      let stopReady: (() => void) | undefined
      const cleanup = () => {
        clearTimeout(deadline)
        cancelPending = undefined
      }
      const deadline = setTimeout(() => {
        cleanup()
        stopReady?.()
        reject(new Error('unconfirmed'))
      }, 10000)
      cancelPending = (error) => {
        cleanup()
        stopReady?.()
        reject(error)
      }
      stopReady = bridge.onReady(() => {
        if (started) {
          disconnect('lost')
          return
        }
        started = true
        cleanup()
        resolve()
      })
      if (closed) {
        cleanup()
        stopReady()
        reject(new BridgePortClosedError('closed'))
      }
    })
    ready = true
    return {
      api: cloudApi(call),
      send: <T,>(payload: CloudSendRequest | CloudCreateRequest | CloudRequest) => call<T>(payload),
      dispose
    }
  } catch (error) {
    dispose()
    throw error
  }
}

export interface CloudEntryProps {
  connect?: (onDisconnect: (reason: 'lost' | 'revoked') => void) => Promise<CloudConnection>
  locale?: Locale
}

export function CloudEntry({ connect = connectCloud, locale }: CloudEntryProps) {
  const text = useMemo(() => COPY[locale ?? detectLocale()], [locale])
  const guardRef = useRef(createCloudRequestGuard())
  const authPendingRef = useRef(false)
  const [authPending, setAuthPending] = useState(false)
  const connRef = useRef<CloudConnection | null>(null)
  const scopeIdRef = useRef<string | null>(null)
  const historyRef = useRef<{ scopeId: string; sessionId: string; historyId: string } | null>(null)
  const historyTokenRef = useRef<{
    conn: number
    ws: number
    scope: number
    history: number
  } | null>(null)
  const busyRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const encryptedScopeRef = useRef<{ workspaceId: string; scopeId: string } | null>(null)
  const waitInFlightRef = useRef<Set<string>>(new Set())
  const scopeWaitInFlightRef = useRef(new Map<string, Promise<unknown>>())
  // In-memory only: drafts and pending tickets are NEVER written to disk.
  const identityEpochRef = useRef(0)
  const draftsRef = useRef<Map<string, string>>(new Map())
  const pendingRef = useRef<Map<string, CloudPendingSubmission>>(new Map())
  const createDraftsRef = useRef<Map<string, string>>(new Map())
  const pendingCreateRef = useRef<Map<string, CloudPendingCreate>>(new Map())
  const [, setComposerTick] = useState(0)
  const [showCreate, setShowCreate] = useState(false)
  const [receiveBusy, setReceiveBusy] = useState(false)
  const loadHistoryRef = useRef<
    | ((
        workspaceId: string,
        activeScopeId: string,
        sessionId: string,
        at: CloudHistoryAt,
        opts?: { busyRetryUsed?: boolean }
      ) => Promise<void>)
    | null
  >(null)

  const [linkPhase, setLinkPhase] = useState<LinkPhase>('connecting')
  const [account, setAccount] = useState<CloudAccountStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [scopePaused, setScopePaused] = useState(false)

  const dirPageRef = useRef<BoundedListPage<CloudWorkspaceItem>>(emptyBoundedListPage())
  const [dirPage, setDirPage] = useState<BoundedListPage<CloudWorkspaceItem>>(dirPageRef.current)
  const dirLoadingRef = useRef(false)
  const [dirLoading, setDirLoading] = useState(false)
  const workspaces = scopePaused ? [] : dirPage.items
  const dirCursor = dirPage.nextCursor
  const dirPrevCursor = dirPage.previousCursor

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [wsStatus, setWsStatus] = useState<CloudWorkspaceStatus | null>(null)
  const [encryptedStatus, setEncryptedStatus] = useState<CloudEncryptedStatus | null>(null)
  const [wsBusy, setWsBusy] = useState(false)

  const [scopeId, setScopeId] = useState<string | null>(null)
  const [openingWindow, setOpeningWindow] = useState<string | null>(null)
  const [scopeEncrypted, setScopeEncrypted] = useState(false)
  const [historyAvailable, setHistoryAvailable] = useState(true)
  const sessionPageRef = useRef<BoundedListPage<CloudSessionItem>>(emptyBoundedListPage())
  const [sessionPage, setSessionPage] = useState<BoundedListPage<CloudSessionItem>>(
    sessionPageRef.current
  )
  const sessionsLoadingRef = useRef(false)
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const sessions = sessionPage.items
  const sessionCursor = sessionPage.nextCursor
  const sessionPrevCursor = sessionPage.previousCursor

  const updateDirPage = useCallback((next: BoundedListPage<CloudWorkspaceItem>) => {
    dirPageRef.current = next
    setDirPage(next)
  }, [])

  const setDirLoadingState = useCallback((next: boolean) => {
    dirLoadingRef.current = next
    setDirLoading(next)
  }, [])

  const updateSessionPage = useCallback((next: BoundedListPage<CloudSessionItem>) => {
    sessionPageRef.current = next
    setSessionPage(next)
  }, [])

  const setSessionsLoadingState = useCallback((next: boolean) => {
    sessionsLoadingRef.current = next
    setSessionsLoading(next)
  }, [])

  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null)
  const [historyId, setHistoryId] = useState<string | null>(null)
  const historyPageRef = useRef<CloudHistoryPage | null>(null)
  const [historyPage, setHistoryPage] = useState<CloudHistoryPage | null>(null)
  const [historyProgress, setHistoryProgress] = useState<'before' | 'after' | null>(null)
  const historyLoadingRef = useRef(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<CloudErrorCode | null>(null)

  const updateHistoryPage = useCallback((next: CloudHistoryPage | null) => {
    historyPageRef.current = next
    setHistoryProgress(null)
    setHistoryPage(next)
  }, [])

  const setHistoryLoadingState = useCallback((next: boolean) => {
    historyLoadingRef.current = next
    setHistoryLoading(next)
  }, [])

  const closeActiveHistoryBestEffort = useCallback(
    (api: CloudApi | undefined, entry: { scopeId: string; historyId: string } | null) => {
      if (!api || !entry) return
      void api.historyClose(entry.scopeId, entry.historyId).catch(() => undefined)
    },
    []
  )

  const demoteAllSubmitting = useCallback(() => {
    let changed = false
    for (const [key, entry] of pendingRef.current.entries()) {
      const next = demoteSubmittingPending(entry)
      if (next && next !== entry) {
        pendingRef.current.set(key, next)
        changed = true
      }
    }
    for (const [key, entry] of pendingCreateRef.current.entries()) {
      const next = demoteSubmittingCloudCreate(entry)
      if (next && next !== entry) {
        pendingCreateRef.current.set(key, next)
        changed = true
      }
    }
    if (changed) setComposerTick((n) => n + 1)
  }, [])

  const clearAllInMemoryDrafts = useCallback(() => {
    identityEpochRef.current += 1
    draftsRef.current.clear()
    pendingRef.current.clear()
    createDraftsRef.current.clear()
    pendingCreateRef.current.clear()
    setShowCreate(false)
    setComposerTick((n) => n + 1)
  }, [])

  const cancelBusyRetry = useCallback(() => {
    if (busyRetryTimerRef.current !== null) {
      clearTimeout(busyRetryTimerRef.current)
      busyRetryTimerRef.current = null
    }
  }, [])

  const clearHistoryState = useCallback(() => {
    // Retiring a history observation unmounts the composer; demote in-flight
    // `submitting` tickets to `unknown` so receipt checking stays available.
    demoteAllSubmitting()
    historyRef.current = null
    historyTokenRef.current = null
    setHistoryId(null)
    updateHistoryPage(null)
    setHistoryLoadingState(false)
    setHistoryError(null)
  }, [demoteAllSubmitting, setHistoryLoadingState, updateHistoryPage])

  const handleTicketOutcome = useCallback(
    (
      epoch: number,
      workspaceId: string,
      encrypted: boolean,
      ticket: { sessionId: string; targetId: string; inputId: string },
      outcome: CloudInputReceiptState
    ) => {
      // Never let a late receipt from a revoked/superseded identity restore state or text.
      if (epoch !== identityEpochRef.current) return
      const key = composerStorageKey(workspaceId, ticket.sessionId, encrypted)
      const result = applyTicketOutcome(pendingRef.current.get(key) ?? null, ticket, outcome)
      if (!result.matched) return
      if (result.nextPending) pendingRef.current.set(key, result.nextPending)
      else pendingRef.current.delete(key)
      if (
        result.clearDraftIfEqual !== null &&
        draftsRef.current.get(key) === result.clearDraftIfEqual
      ) {
        draftsRef.current.delete(key)
      }
      setComposerTick((n) => n + 1)
    },
    []
  )

  const handleCreateTicketOutcome = useCallback(
    (epoch: number, ticket: CloudCreateTicket, outcome: CloudInputReceiptState): boolean => {
      if (epoch !== identityEpochRef.current) return false
      const key = ticket.workspaceId
      const result = applyCreateTicketOutcome(
        pendingCreateRef.current.get(key) ?? null,
        ticket,
        outcome
      )
      if (!result.matched) return false
      if (result.nextPending) pendingCreateRef.current.set(key, result.nextPending)
      else pendingCreateRef.current.delete(key)
      if (
        result.clearDraftIfEqual !== null &&
        createDraftsRef.current.get(key) === result.clearDraftIfEqual
      ) {
        createDraftsRef.current.delete(key)
      }
      setComposerTick((n) => n + 1)
      return true
    },
    []
  )

  const clearScopeState = useCallback(() => {
    setScopePaused(false)
    scopeIdRef.current = null
    encryptedScopeRef.current = null
    setScopeId(null)
    setScopeEncrypted(false)
    setHistoryAvailable(true)
    updateSessionPage(emptyBoundedListPage())
    setSessionsLoadingState(false)
    setSelectedSessionId(null)
    setShowCreate(false)
    clearHistoryState()
  }, [clearHistoryState, setSessionsLoadingState, updateSessionPage])

  const clearProjection = useCallback(() => {
    updateDirPage(emptyBoundedListPage())
    setDirLoadingState(false)
    setSelectedId(null)
    setWsStatus(null)
    setEncryptedStatus(null)
    setWsBusy(false)
    setReceiveBusy(false)
    cancelBusyRetry()
    clearScopeState()
  }, [cancelBusyRetry, clearScopeState, setDirLoadingState, updateDirPage])

  const closeActiveScopeBestEffort = useCallback((api: CloudApi | undefined, id: string | null) => {
    if (!api || !id) return
    void api.close(id).catch(() => undefined)
  }, [])

  const revokeAndClear = useCallback(
    (phase: 'disconnected' | 'revoked', code?: CloudErrorCode) => {
      guardRef.current.invalidateAll()
      cancelBusyRetry()
      const active = connRef.current
      const activeScope = scopeIdRef.current
      const activeHistory = historyRef.current
      connRef.current = null
      clearProjection()
      if (phase === 'revoked' || code === 'unauthorized' || code === 'stale' || code === 'closed') {
        clearAllInMemoryDrafts()
      }
      setAccount(null)
      setLinkPhase(phase)
      if (code) setError(code)
      closeActiveHistoryBestEffort(active?.api, activeHistory)
      closeActiveScopeBestEffort(active?.api, activeScope)
      active?.dispose()
    },
    [
      cancelBusyRetry,
      clearAllInMemoryDrafts,
      clearProjection,
      closeActiveHistoryBestEffort,
      closeActiveScopeBestEffort
    ]
  )

  const handleAuthClear = useCallback(() => {
    authPendingRef.current = true
    setAuthPending(true)
    revokeAndClear('revoked')
    setError(null)
    setNotice(null)
  }, [revokeAndClear])

  const probeWorkspaceAuth = useCallback(
    async (
      conn: CloudConnection,
      workspaceId: string,
      encrypted: boolean,
      isCurrent: () => boolean
    ): Promise<
      | {
          ok: true
          account: CloudAccountStatus
          workspaceStatus?: CloudWorkspaceStatus
          encryptedStatus?: CloudEncryptedStatus
        }
      | { ok: false; code: 'unauthorized' | null }
      | null
    > => {
      const accountStatus = await conn.api.status()
      if (!isCurrent()) return null
      if (accountStatus.account !== 'verified') {
        return { ok: false, code: 'unauthorized' }
      }
      if (encrypted) {
        const encStatus = await conn.api.encryptedStatus(workspaceId)
        if (!isCurrent()) return null
        return shouldRetainTicketsOnStale({
          code: 'stale',
          account: accountStatus,
          encrypted: true,
          encryptedStatus: encStatus
        })
          ? { ok: true, account: accountStatus, encryptedStatus: encStatus }
          : { ok: false, code: null }
      }
      const nextWsStatus = await conn.api.workspaceStatus(workspaceId, true)
      if (!isCurrent()) return null
      return shouldRetainTicketsOnStale({
        code: 'stale',
        account: accountStatus,
        encrypted: false,
        workspaceStatus: nextWsStatus
      })
        ? { ok: true, account: accountStatus, workspaceStatus: nextWsStatus }
        : { ok: false, code: null }
    },
    []
  )

  // On `stale` from non-history endpoints, immediately drop the stale scope/projection
  // and verify on the pinned connection whether the same verified account still holds
  // workspace authorization. Any failure, switch, or unverified state wipes drafts/tickets.
  const handleScopedRevocationOrStale = useCallback(
    async (
      code: CloudErrorCode,
      opts: { workspaceId: string | null; encrypted: boolean; clearDir?: boolean }
    ) => {
      // A role check can close this scope before the idle wait returns.
      // The live bridge can still distinguish revocation from a lost port.
      const closedList =
        code === 'closed' &&
        !opts.encrypted &&
        scopeIdRef.current !== null &&
        connRef.current !== null
      if (code !== 'stale' && !closedList) {
        clearAllInMemoryDrafts()
        revokeAndClear(code === 'unauthorized' ? 'revoked' : 'disconnected', code)
        return
      }
      if (closedList) clearAllInMemoryDrafts()
      const conn = connRef.current
      const prevScope = scopeIdRef.current
      const prevHistory = historyRef.current
      const probeToken = guardRef.current.nextWorkspace()
      cancelBusyRetry()
      if (opts.clearDir) {
        clearProjection()
      } else {
        setWsStatus(null)
        setEncryptedStatus(null)
        setReceiveBusy(false)
        clearScopeState()
      }
      closeActiveHistoryBestEffort(conn?.api, prevHistory)
      closeActiveScopeBestEffort(conn?.api, prevScope)
      if (!conn || !opts.workspaceId) {
        clearAllInMemoryDrafts()
        revokeAndClear('revoked', code)
        return
      }
      if (!opts.clearDir) setWsBusy(true)
      try {
        const result = await probeWorkspaceAuth(conn, opts.workspaceId, opts.encrypted, () =>
          guardRef.current.isWorkspaceCurrent(probeToken)
        )
        if (!result) return
        if (!result.ok) {
          clearAllInMemoryDrafts()
          revokeAndClear('revoked', result.code ?? code)
          return
        }
        setAccount(result.account)
        if (!opts.clearDir) {
          if (result.encryptedStatus) setEncryptedStatus(result.encryptedStatus)
          if (result.workspaceStatus) setWsStatus(result.workspaceStatus)
        }
        setError(code)
      } catch (probeReason) {
        if (!guardRef.current.isWorkspaceCurrent(probeToken)) return
        const probeCode = normalizeCloudError(probeReason)
        clearAllInMemoryDrafts()
        revokeAndClear('revoked', probeCode === 'unauthorized' ? 'unauthorized' : code)
      } finally {
        if (!opts.clearDir && guardRef.current.isWorkspaceCurrent(probeToken)) setWsBusy(false)
      }
    },
    [
      cancelBusyRetry,
      clearAllInMemoryDrafts,
      clearProjection,
      clearScopeState,
      closeActiveHistoryBestEffort,
      closeActiveScopeBestEffort,
      probeWorkspaceAuth,
      revokeAndClear
    ]
  )

  // Changing the selection must not restart the connection effect. Only a
  // user-initiated page change has a previous workspace to revalidate.
  const requestDirectoryPage = useCallback(
    async (
      opts: { direction?: 'first' | 'prev' | 'next'; refresh?: boolean },
      selection: { workspaceId: string | null; encrypted: boolean } = {
        workspaceId: null,
        encrypted: false
      }
    ) => {
      const conn = connRef.current
      if (!conn) return
      const direction = opts.direction ?? 'first'
      const isEdgeStep = direction === 'prev' || direction === 'next'
      let requestedCursor: string | null = null
      let basePage: BoundedListPage<CloudWorkspaceItem>
      if (isEdgeStep) {
        if (dirLoadingRef.current) return
        const consumed = consumePageCursor(dirPageRef.current, direction)
        if (!consumed.cursor) return
        requestedCursor = consumed.cursor
        basePage = consumed.page
      } else {
        basePage = emptyBoundedListPage()
      }
      const token = guardRef.current.nextDirectory()
      setError(null)
      setNotice(null)
      // Every directory generation invalidates the previous authority watch.
      // Returning to its page must never restore that unwatched projection.
      closeActiveHistoryBestEffort(conn.api, historyRef.current)
      closeActiveScopeBestEffort(conn.api, scopeIdRef.current)
      clearProjection()
      setDirLoadingState(true)
      try {
        const page = await conn.api.list({
          after: direction === 'next' ? (requestedCursor ?? undefined) : undefined,
          before: direction === 'prev' ? (requestedCursor ?? undefined) : undefined,
          limit: CLOUD_LIST_LIMIT,
          refresh: isEdgeStep ? undefined : opts.refresh
        })
        if (!guardRef.current.isDirectoryCurrent(token)) return
        updateDirPage(
          applyBoundedListPage(
            basePage,
            direction,
            requestedCursor,
            page.items,
            { previousCursor: page.previousCursor, nextCursor: page.nextCursor },
            CLOUD_LIST_LIMIT,
            (item) => item.workspaceId
          )
        )
        setAccount({
          account: 'verified',
          cloud: 'online',
          directory: 'ready',
          verifiedAt: page.verifiedAt
        })
      } catch (reason) {
        if (!guardRef.current.isDirectoryCurrent(token)) return
        const code = normalizeCloudError(reason)
        if (isRevocationError(code)) {
          void handleScopedRevocationOrStale(code, { ...selection, clearDir: true })
        } else {
          updateDirPage(invalidateBoundedListCursors(dirPageRef.current))
          setError(code)
        }
      } finally {
        if (guardRef.current.isDirectoryCurrent(token)) setDirLoadingState(false)
      }
    },
    [
      clearProjection,
      closeActiveHistoryBestEffort,
      closeActiveScopeBestEffort,
      handleScopedRevocationOrStale,
      setDirLoadingState,
      updateDirPage
    ]
  )

  const establishConnection = useCallback(
    async (isReconnect: boolean) => {
      if (authPendingRef.current) return
      const prev = connRef.current
      const prevScope = scopeIdRef.current
      const prevHistory = historyRef.current
      guardRef.current.invalidateAll()
      connRef.current = null
      clearProjection()
      setAccount(null)
      setError(null)
      setNotice(null)
      setLinkPhase('connecting')
      closeActiveHistoryBestEffort(prev?.api, prevHistory)
      closeActiveScopeBestEffort(prev?.api, prevScope)
      prev?.dispose()

      const connToken = guardRef.current.nextConnection()
      try {
        const nextConn = await connect((reason) => {
          if (!guardRef.current.isConnectionCurrent(connToken)) return
          revokeAndClear(reason === 'revoked' ? 'revoked' : 'disconnected')
        })
        if (!guardRef.current.isConnectionCurrent(connToken)) {
          nextConn.dispose()
          return
        }
        connRef.current = nextConn
        setLinkPhase('connected')

        const status = await nextConn.api.status()
        if (!guardRef.current.isConnectionCurrent(connToken)) return
        setAccount(status)
        if (status.account !== 'verified') {
          clearAllInMemoryDrafts()
          clearProjection()
          return
        }
        // After an explicit reconnect, never auto-replay prior mutations or cursors.
        if (isReconnect) {
          setNotice(text.reconnectedHint)
          return
        }
        await requestDirectoryPage({ refresh: false })
      } catch (reason) {
        if (!guardRef.current.isConnectionCurrent(connToken)) return
        const code = normalizeCloudError(reason)
        setLinkPhase(code === 'unauthorized' ? 'revoked' : 'disconnected')
        setError(code)
      }
    },
    [
      clearAllInMemoryDrafts,
      clearProjection,
      closeActiveHistoryBestEffort,
      closeActiveScopeBestEffort,
      connect,
      requestDirectoryPage,
      revokeAndClear,
      text.reconnectedHint
    ]
  )

  useEffect(() => {
    void establishConnection(false)
    return () => {
      const active = connRef.current
      const activeScope = scopeIdRef.current
      const activeHistory = historyRef.current
      guardRef.current.invalidateAll()
      cancelBusyRetry()
      connRef.current = null
      scopeIdRef.current = null
      historyRef.current = null
      historyTokenRef.current = null
      encryptedScopeRef.current = null
      waitInFlightRef.current.clear()
      scopeWaitInFlightRef.current.clear()
      closeActiveHistoryBestEffort(active?.api, activeHistory)
      closeActiveScopeBestEffort(active?.api, activeScope)
      active?.dispose()
    }
  }, [
    cancelBusyRetry,
    closeActiveHistoryBestEffort,
    closeActiveScopeBestEffort,
    establishConnection
  ])

  const selectWorkspace = useCallback(
    async (item: CloudWorkspaceItem) => {
      const conn = connRef.current
      if (!conn) return
      const prevScope = scopeIdRef.current
      const prevHistory = historyRef.current
      const token = guardRef.current.nextWorkspace()
      clearScopeState()
      setSelectedId(item.workspaceId)
      setWsStatus(null)
      setEncryptedStatus(null)
      setError(null)
      setWsBusy(true)
      closeActiveHistoryBestEffort(conn.api, prevHistory)
      closeActiveScopeBestEffort(conn.api, prevScope)
      try {
        if (item.mode === 'encrypted') {
          const status = await conn.api.encryptedStatus(item.workspaceId)
          if (!guardRef.current.isWorkspaceCurrent(token)) return
          setEncryptedStatus(status)
        } else {
          const status = await conn.api.workspaceStatus(item.workspaceId, false)
          if (!guardRef.current.isWorkspaceCurrent(token)) return
          setWsStatus(status)
        }
      } catch (reason) {
        if (!guardRef.current.isWorkspaceCurrent(token)) return
        const code = normalizeCloudError(reason)
        if (isRevocationError(code)) {
          void handleScopedRevocationOrStale(code, {
            workspaceId: item.workspaceId,
            encrypted: item.mode === 'encrypted'
          })
        } else {
          setError(code)
        }
      } finally {
        if (guardRef.current.isWorkspaceCurrent(token)) setWsBusy(false)
      }
    },
    [
      clearScopeState,
      closeActiveHistoryBestEffort,
      closeActiveScopeBestEffort,
      handleScopedRevocationOrStale
    ]
  )

  const refreshEncryptedStatus = useCallback(
    async (workspaceId: string, token: { conn: number; ws: number }, silent = false) => {
      const conn = connRef.current
      if (!conn) return
      if (!silent) {
        setWsBusy(true)
        setError(null)
      }
      try {
        const status = await conn.api.encryptedStatus(workspaceId)
        if (!guardRef.current.isWorkspaceCurrent(token)) return
        setEncryptedStatus(status)
      } catch (reason) {
        if (!guardRef.current.isWorkspaceCurrent(token)) return
        const code = normalizeCloudError(reason)
        if (isRevocationError(code)) {
          void handleScopedRevocationOrStale(code, { workspaceId, encrypted: true })
        } else if (!silent) {
          setError(code)
        }
      } finally {
        if (!silent && guardRef.current.isWorkspaceCurrent(token)) setWsBusy(false)
      }
    },
    [handleScopedRevocationOrStale]
  )

  const handleCheckEncryptedStatus = useCallback(async () => {
    if (!selectedId) return
    const token = guardRef.current.nextWorkspace()
    const prevScope = scopeIdRef.current
    const prevHistory = historyRef.current
    const conn = connRef.current
    clearScopeState()
    closeActiveHistoryBestEffort(conn?.api, prevHistory)
    closeActiveScopeBestEffort(conn?.api, prevScope)
    await refreshEncryptedStatus(selectedId, token)
  }, [
    clearScopeState,
    closeActiveHistoryBestEffort,
    closeActiveScopeBestEffort,
    refreshEncryptedStatus,
    selectedId
  ])

  const handleOpenEncryptedSessions = useCallback(async () => {
    const conn = connRef.current
    if (!conn || !selectedId) return
    const prevScope = scopeIdRef.current
    const prevHistory = historyRef.current
    const token = guardRef.current.nextScope()
    scopeIdRef.current = null
    encryptedScopeRef.current = null
    setScopeId(null)
    setScopeEncrypted(true)
    setHistoryAvailable(false)
    updateSessionPage(emptyBoundedListPage())
    setSelectedSessionId(null)
    clearHistoryState()
    setSessionsLoadingState(true)
    setError(null)
    closeActiveHistoryBestEffort(conn.api, prevHistory)
    if (prevScope) {
      await conn.api.close(prevScope).catch(() => undefined)
      if (!guardRef.current.isScopeCurrent(token)) return
    }
    try {
      const page = await conn.api.encryptedOpen(selectedId, CLOUD_SESSION_LIMIT)
      if (!guardRef.current.isScopeCurrent(token)) {
        void conn.api.close(page.scopeId).catch(() => undefined)
        return
      }
      scopeIdRef.current = page.scopeId
      encryptedScopeRef.current = { workspaceId: page.workspaceId, scopeId: page.scopeId }
      setScopeId(page.scopeId)
      setScopeEncrypted(true)
      setHistoryAvailable(page.historyAvailable)
      updateSessionPage(
        applyBoundedListPage(
          emptyBoundedListPage(),
          'first',
          null,
          page.items,
          { previousCursor: page.previousCursor, nextCursor: page.nextCursor },
          CLOUD_SESSION_LIMIT,
          (item) => item.sessionId
        )
      )
    } catch (reason) {
      if (!guardRef.current.isScopeCurrent(token)) return
      const code = normalizeCloudError(reason)
      // Contract: on failure clear results and query `encryptedStatus` again.
      scopeIdRef.current = null
      encryptedScopeRef.current = null
      setScopeId(null)
      updateSessionPage(emptyBoundedListPage())
      setSelectedSessionId(null)
      clearHistoryState()
      if (isRevocationError(code)) {
        void handleScopedRevocationOrStale(code, { workspaceId: selectedId, encrypted: true })
      } else {
        setError(code)
        await refreshEncryptedStatus(selectedId, token, true)
      }
    } finally {
      if (guardRef.current.isScopeCurrent(token)) setSessionsLoadingState(false)
    }
  }, [
    clearHistoryState,
    closeActiveHistoryBestEffort,
    handleScopedRevocationOrStale,
    refreshEncryptedStatus,
    selectedId,
    setSessionsLoadingState,
    updateSessionPage
  ])

  const handleEncryptedReceive = useCallback(async () => {
    const conn = connRef.current
    if (
      !conn ||
      !selectedId ||
      scopeIdRef.current !== null ||
      linkPhase !== 'connected' ||
      account?.account !== 'verified' ||
      account.directory !== 'ready' ||
      encryptedStatus?.state !== 'keysPending' ||
      receiveBusy ||
      wsBusy ||
      sessionsLoading
    ) {
      return
    }
    const token = guardRef.current.nextWorkspace()
    setReceiveBusy(true)
    setError(null)
    setNotice(null)
    try {
      const res = await conn.api.encryptedReceive(selectedId)
      if (!guardRef.current.isWorkspaceCurrent(token)) return
      setEncryptedStatus(res)
      if (res.state === 'ready') {
        await handleOpenEncryptedSessions()
      } else {
        setNotice(text.keysStillPending)
      }
    } catch (reason) {
      if (!guardRef.current.isWorkspaceCurrent(token)) return
      const code = normalizeCloudError(reason)
      if (isRevocationError(code)) {
        void handleScopedRevocationOrStale(code, { workspaceId: selectedId, encrypted: true })
      } else {
        setError(code)
        await refreshEncryptedStatus(selectedId, token, true)
      }
    } finally {
      if (guardRef.current.isWorkspaceCurrent(token)) setReceiveBusy(false)
    }
  }, [
    account,
    encryptedStatus?.state,
    handleOpenEncryptedSessions,
    handleScopedRevocationOrStale,
    linkPhase,
    receiveBusy,
    refreshEncryptedStatus,
    selectedId,
    sessionsLoading,
    text.keysStillPending,
    wsBusy
  ])

  const handleVerifyAccess = useCallback(async () => {
    const conn = connRef.current
    if (!conn || !selectedId) return
    const prevScope = scopeIdRef.current
    const prevHistory = historyRef.current
    const token = guardRef.current.nextWorkspace()
    clearScopeState()
    setWsBusy(true)
    setError(null)
    closeActiveHistoryBestEffort(conn.api, prevHistory)
    closeActiveScopeBestEffort(conn.api, prevScope)
    try {
      const triggered = await conn.api.reconnect(selectedId)
      if (!guardRef.current.isWorkspaceCurrent(token)) return
      if (triggered.result === 'blocked') {
        const refreshed = await conn.api.workspaceStatus(selectedId, false)
        if (!guardRef.current.isWorkspaceCurrent(token)) return
        setWsStatus(refreshed)
        return
      }
      // Single bounded wait observation (`wait: true`), no client polling loop.
      const checked = await conn.api.workspaceStatus(selectedId, true)
      if (!guardRef.current.isWorkspaceCurrent(token)) return
      setWsStatus(checked)
    } catch (reason) {
      if (!guardRef.current.isWorkspaceCurrent(token)) return
      const code = normalizeCloudError(reason)
      if (isRevocationError(code)) {
        void handleScopedRevocationOrStale(code, { workspaceId: selectedId, encrypted: false })
      } else {
        setError(code)
      }
    } finally {
      if (guardRef.current.isWorkspaceCurrent(token)) setWsBusy(false)
    }
  }, [
    clearScopeState,
    closeActiveHistoryBestEffort,
    closeActiveScopeBestEffort,
    handleScopedRevocationOrStale,
    selectedId
  ])

  const handleOpenSessions = useCallback(async () => {
    const conn = connRef.current
    if (!conn || !selectedId || !wsStatus?.actions.open) return
    const prevScope = scopeIdRef.current
    const prevHistory = historyRef.current
    const token = guardRef.current.nextScope()
    clearScopeState()
    setSessionsLoadingState(true)
    setError(null)
    closeActiveHistoryBestEffort(conn.api, prevHistory)
    if (prevScope) {
      // Await close before opening another workspace so the server does not return `busy`.
      await conn.api.close(prevScope).catch(() => undefined)
      if (!guardRef.current.isScopeCurrent(token)) return
    }
    try {
      const page = await conn.api.open(selectedId, CLOUD_SESSION_LIMIT)
      if (!guardRef.current.isScopeCurrent(token)) {
        void conn.api.close(page.scopeId).catch(() => undefined)
        return
      }
      scopeIdRef.current = page.scopeId
      encryptedScopeRef.current = null
      setScopeId(page.scopeId)
      setScopeEncrypted(false)
      setHistoryAvailable(true)
      updateSessionPage(
        applyBoundedListPage(
          emptyBoundedListPage(),
          'first',
          null,
          page.items,
          { previousCursor: page.previousCursor, nextCursor: page.nextCursor },
          CLOUD_SESSION_LIMIT,
          (item) => item.sessionId
        )
      )
    } catch (reason) {
      if (!guardRef.current.isScopeCurrent(token)) return
      const code = normalizeCloudError(reason)
      if (isRevocationError(code)) {
        void handleScopedRevocationOrStale(code, { workspaceId: selectedId, encrypted: false })
      } else {
        setError(code)
      }
    } finally {
      if (guardRef.current.isScopeCurrent(token)) setSessionsLoadingState(false)
    }
  }, [
    clearScopeState,
    closeActiveHistoryBestEffort,
    handleScopedRevocationOrStale,
    selectedId,
    setSessionsLoadingState,
    updateSessionPage,
    wsStatus
  ])

  const loadSessionsPage = useCallback(
    async (mode: 'first' | 'prev' | 'next') => {
      const conn = connRef.current
      if (!conn || !selectedId || !scopeId || sessionsLoadingRef.current) return
      let requestedCursor: string | null = null
      let basePage: BoundedListPage<CloudSessionItem>
      if (mode === 'prev' || mode === 'next') {
        const consumed = consumePageCursor(sessionPageRef.current, mode)
        if (!consumed.cursor) return
        requestedCursor = consumed.cursor
        basePage = consumed.page
        updateSessionPage(consumed.page)
      } else {
        basePage = invalidateBoundedListCursors(sessionPageRef.current)
        updateSessionPage(basePage)
      }
      const token = guardRef.current.scopeToken()
      setSessionsLoadingState(true)
      setError(null)
      try {
        const cursorArg =
          mode === 'next'
            ? { after: requestedCursor }
            : mode === 'prev'
              ? { before: requestedCursor }
              : null
        const page = await conn.api.sessions(selectedId, scopeId, cursorArg, CLOUD_SESSION_LIMIT)
        if (!guardRef.current.isScopeCurrent(token)) return
        updateSessionPage(
          applyBoundedListPage(
            basePage,
            mode,
            requestedCursor,
            page.items,
            { previousCursor: page.previousCursor, nextCursor: page.nextCursor },
            CLOUD_SESSION_LIMIT,
            (item) => item.sessionId
          )
        )
        return true
      } catch (reason) {
        if (!guardRef.current.isScopeCurrent(token)) return
        const code = normalizeCloudError(reason)
        if (isRevocationError(code)) {
          void handleScopedRevocationOrStale(code, {
            workspaceId: selectedId,
            encrypted: scopeEncrypted
          })
        } else {
          updateSessionPage(invalidateBoundedListCursors(sessionPageRef.current))
          setError(code)
        }
      } finally {
        if (guardRef.current.isScopeCurrent(token)) setSessionsLoadingState(false)
      }
    },
    [
      handleScopedRevocationOrStale,
      scopeEncrypted,
      scopeId,
      selectedId,
      setSessionsLoadingState,
      updateSessionPage
    ]
  )

  const probeHistoryScope = useCallback(
    async (
      code: CloudErrorCode,
      token: { conn: number; ws: number; scope: number; history: number },
      workspaceId: string,
      encrypted: boolean
    ) => {
      const conn = connRef.current
      if (!conn) return
      const scopeToken = { conn: token.conn, ws: token.ws, scope: token.scope }
      try {
        const result = await probeWorkspaceAuth(conn, workspaceId, encrypted, () =>
          guardRef.current.isScopeCurrent(scopeToken)
        )
        if (!result) return
        if (!result.ok) {
          clearAllInMemoryDrafts()
          revokeAndClear('revoked', result.code ?? code)
          return
        }
        // Account and scope remain authorized; surface observation error without disconnecting.
        if (guardRef.current.isHistoryCurrent(token)) {
          setHistoryError(code)
        }
      } catch (probeReason) {
        if (!guardRef.current.isScopeCurrent(scopeToken)) return
        const probeCode = normalizeCloudError(probeReason)
        if (isRevocationError(probeCode)) {
          clearAllInMemoryDrafts()
          revokeAndClear('revoked', probeCode === 'unauthorized' ? 'unauthorized' : code)
          return
        }
        if (guardRef.current.isHistoryCurrent(token)) {
          setHistoryError(code)
        }
      }
    },
    [clearAllInMemoryDrafts, probeWorkspaceAuth, revokeAndClear]
  )

  const loadHistory = useCallback(
    async (
      workspaceId: string,
      activeScopeId: string,
      sessionId: string,
      at: CloudHistoryAt,
      opts?: { busyRetryUsed?: boolean }
    ) => {
      const conn = connRef.current
      if (!conn) return
      const isTail = at === 'tail'
      const busyRetryUsed = opts?.busyRetryUsed === true
      const prevHistory = historyRef.current
      const isEncrypted = encryptedScopeRef.current?.scopeId === activeScopeId
      let expectedHistoryId: string | undefined
      let expectedRevision: number | undefined
      if (at !== 'tail') {
        const currentPage = historyPageRef.current
        const step = validateHistoryStep(
          prevHistory &&
            prevHistory.scopeId === activeScopeId &&
            prevHistory.sessionId === sessionId &&
            currentPage
            ? {
                historyId: prevHistory.historyId,
                revision: currentPage.revision,
                before: currentPage.before,
                after: currentPage.after
              }
            : null,
          at,
          historyLoadingRef.current
        )
        if (step === 'busy') return
        if (step === 'stale') {
          cancelBusyRetry()
          guardRef.current.nextHistory()
          clearHistoryState()
          if (prevHistory) {
            closeActiveHistoryBestEffort(conn.api, prevHistory)
          }
          setHistoryError('stale')
          return
        }
        expectedHistoryId = step.expectedHistoryId
        expectedRevision = step.expectedRevision
      }
      cancelBusyRetry()
      const token = guardRef.current.nextHistory()
      setHistoryError(null)
      setSelectedSessionId(sessionId)
      if (isTail) {
        // Fresh tail replaces any previous history immediately; never retain stale text.
        clearHistoryState()
        setHistoryLoadingState(true)
        if (prevHistory) {
          closeActiveHistoryBestEffort(conn.api, prevHistory)
        }
      } else {
        setHistoryLoadingState(true)
      }
      let retrying = false
      try {
        const res = await conn.api.history({
          workspaceId,
          scopeId: activeScopeId,
          sessionId,
          at,
          limit: CLOUD_HISTORY_LIMIT,
          bytes: CLOUD_HISTORY_BYTES,
          expectedHistoryId,
          expectedRevision
        })
        if (!guardRef.current.isHistoryCurrent(token)) {
          if (isTail) {
            closeActiveHistoryBestEffort(conn.api, {
              scopeId: res.scopeId,
              historyId: res.historyId
            })
          }
          return
        }
        if (
          !isTail &&
          (historyRef.current !== prevHistory ||
            historyPageRef.current?.revision !== expectedRevision)
        ) {
          return
        }
        if (res.page === null) {
          // Keep the same page, its opaque edge and the outstanding historyWait.
          // Another explicit click advances the next bounded segment.
          historyTokenRef.current = token
          setHistoryProgress('before' in res.catchingUp ? 'before' : 'after')
          return
        }
        historyRef.current = {
          scopeId: res.scopeId,
          sessionId: res.sessionId,
          historyId: res.historyId
        }
        historyTokenRef.current = token
        setHistoryId(res.historyId)
        updateHistoryPage(res.page)
      } catch (reason) {
        if (!guardRef.current.isHistoryCurrent(token)) return
        const code = normalizeCloudError(reason)
        // Always clear displayed history pages and cursors immediately on error.
        clearHistoryState()
        if (prevHistory && !isTail) {
          closeActiveHistoryBestEffort(conn.api, prevHistory)
        }
        const action = classifyHistoryError(code, { isTail, fromWait: false, busyRetryUsed })
        if (action === 'revoke') {
          clearAllInMemoryDrafts()
          revokeAndClear('revoked', code)
        } else if (action === 'retryTailOnce') {
          retrying = true
          setHistoryLoadingState(true)
          busyRetryTimerRef.current = setTimeout(() => {
            busyRetryTimerRef.current = null
            if (!guardRef.current.isHistoryCurrent(token)) return
            void loadHistoryRef.current?.(workspaceId, activeScopeId, sessionId, 'tail', {
              busyRetryUsed: true
            })
          }, 120)
        } else if (action === 'probeScope') {
          void probeHistoryScope(code, token, workspaceId, isEncrypted)
        } else {
          setHistoryError(code)
        }
      } finally {
        if (!retrying && guardRef.current.isHistoryCurrent(token)) setHistoryLoadingState(false)
      }
    },
    [
      cancelBusyRetry,
      clearAllInMemoryDrafts,
      clearHistoryState,
      closeActiveHistoryBestEffort,
      probeHistoryScope,
      revokeAndClear,
      setHistoryLoadingState,
      updateHistoryPage
    ]
  )

  useEffect(() => {
    loadHistoryRef.current = loadHistory
  }, [loadHistory])

  // A hidden window cannot keep a rendered page after its last wait stops.
  // Keep only the scope handle and drafts. Re-read the list, then ask Rust
  // for a newly authorized tail, never an old edge or a pending mutation.
  useLayoutEffect(() => {
    if (!selectedId || !scopeId) return
    const conn = connRef.current
    if (!conn) return
    const guard = guardRef.current
    let paused: ReturnType<typeof guard.scopeToken> | undefined
    const suspend = () => {
      if (scopeIdRef.current !== scopeId || connRef.current !== conn) return
      paused = guard.nextScope()
      const previous = historyRef.current
      cancelBusyRetry()
      clearHistoryState()
      closeActiveHistoryBestEffort(conn.api, previous)
      updateSessionPage(emptyBoundedListPage())
      setSessionsLoadingState(false)
      setScopePaused(true)
    }
    const resume = async () => {
      const token = paused
      paused = undefined
      if (!token || !guard.isScopeCurrent(token)) return
      const loaded = await loadSessionsPage('first')
      if (!guard.isScopeCurrent(token)) return
      if (!loaded) {
        guard.nextScope()
        clearScopeState()
        closeActiveScopeBestEffort(conn.api, scopeId)
        return
      }
      setScopePaused(false)
      if (selectedSessionId && historyAvailable) {
        await loadHistory(selectedId, scopeId, selectedSessionId, 'tail')
      }
    }
    let initial = true
    const unsubscribe = subscribeWindowVisibility((visible) => {
      if (visible) void resume()
      else if (initial) suspend()
      else flushSync(suspend)
    })
    initial = false
    return unsubscribe
  }, [
    cancelBusyRetry,
    clearHistoryState,
    clearScopeState,
    closeActiveHistoryBestEffort,
    closeActiveScopeBestEffort,
    historyAvailable,
    loadHistory,
    loadSessionsPage,
    scopeId,
    selectedId,
    selectedSessionId,
    setSessionsLoadingState,
    updateSessionPage
  ])

  // Keep exactly one outstanding `historyWait` for the currently visible history.
  // Never clear the in-flight key synchronously on React StrictMode cleanup, or a
  // duplicate request hits Rust `try_lock` (`busy`) and kills the observation.
  useEffect(() => {
    if (!selectedId || !scopeId || !selectedSessionId || !historyId || linkPhase !== 'connected') {
      return
    }
    const conn = connRef.current
    if (!conn || waitInFlightRef.current.has(historyId)) return
    let cancelled = false
    const watchKey = historyId
    const watchWorkspaceId = selectedId
    const watchScopeId = scopeId
    const watchSessionId = selectedSessionId
    const watchToken = historyTokenRef.current
    const watchEncrypted = encryptedScopeRef.current?.scopeId === watchScopeId
    if (!watchToken || !guardRef.current.isHistoryCurrent(watchToken)) return
    waitInFlightRef.current.add(watchKey)

    const observe = async () => {
      try {
        while (!cancelled) {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            break
          }
          const active = historyRef.current
          if (
            !active ||
            active.scopeId !== watchScopeId ||
            active.sessionId !== watchSessionId ||
            active.historyId !== watchKey
          ) {
            break
          }
          try {
            const res = await conn.api.historyWait(
              watchWorkspaceId,
              watchScopeId,
              watchSessionId,
              watchKey
            )
            if (cancelled) return
            const stillActive = historyRef.current
            if (
              !stillActive ||
              stillActive.scopeId !== watchScopeId ||
              stillActive.sessionId !== watchSessionId ||
              stillActive.historyId !== watchKey
            ) {
              return
            }
            if (res.changed) {
              // Clear page and cursors immediately, then load a fresh tail only while visible.
              guardRef.current.nextHistory()
              clearHistoryState()
              if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
                void loadHistoryRef.current?.(
                  watchWorkspaceId,
                  watchScopeId,
                  watchSessionId,
                  'tail'
                )
              }
              return
            }
            // `changed === false` follows a bounded wait; re-arm the single request.
          } catch (reason) {
            if (cancelled) return
            const stillActive = historyRef.current
            if (
              !stillActive ||
              stillActive.scopeId !== watchScopeId ||
              stillActive.sessionId !== watchSessionId ||
              stillActive.historyId !== watchKey
            ) {
              return
            }
            const code = normalizeCloudError(reason)
            if (code === 'busy') {
              // Concurrent duplicate wait on the same observation; keep current history intact.
              return
            }
            const action = classifyHistoryError(code, {
              isTail: false,
              fromWait: true,
              busyRetryUsed: true
            })
            // Retire any continuation still in flight, even when its caller
            // receives a progress reply after this observation was invalidated.
            const retired = guardRef.current.nextHistory()
            clearHistoryState()
            if (action === 'revoke') {
              clearAllInMemoryDrafts()
              revokeAndClear('revoked', code)
            } else if (action === 'probeScope') {
              void probeHistoryScope(code, retired, watchWorkspaceId, watchEncrypted)
            } else {
              setHistoryError(code)
            }
            return
          }
        }
      } finally {
        waitInFlightRef.current.delete(watchKey)
      }
    }

    void observe()
    return () => {
      cancelled = true
    }
  }, [
    clearAllInMemoryDrafts,
    clearHistoryState,
    historyId,
    linkPhase,
    probeHistoryScope,
    revokeAndClear,
    scopeId,
    selectedId,
    selectedSessionId
  ])

  // A plaintext history already renews owner and machine access while it is
  // visible. The encrypted lease also covers the device, even with a history.
  // A retired history may still be verifying the scope after a closed or
  // stale reply. Let that check finish before the list renews the same lease.
  const watchList =
    scopeEncrypted ||
    (!historyId &&
      !historyLoading &&
      !sessionsLoading &&
      (!selectedSessionId || historyError !== null))
  useEffect(() => {
    if (!selectedId || !scopeId || !watchList || scopePaused || linkPhase !== 'connected') {
      return
    }
    const conn = connRef.current
    const watchKey = `${selectedId}\0${scopeId}`
    if (!conn) return
    let cancelled = false
    const watchWorkspaceId = selectedId
    const watchScopeId = scopeId
    const watchToken = guardRef.current.scopeToken()
    const waits = scopeWaitInFlightRef.current

    const current = () => {
      if (
        cancelled ||
        scopeIdRef.current !== watchScopeId ||
        !guardRef.current.isScopeCurrent(watchToken)
      )
        return false
      if (!scopeEncrypted) {
        return !historyRef.current && !historyLoadingRef.current && !sessionsLoadingRef.current
      }
      const active = encryptedScopeRef.current
      return active?.workspaceId === watchWorkspaceId && active.scopeId === watchScopeId
    }

    const observe = async () => {
      // Rapid hide/show or a StrictMode remount may leave one bounded wait
      // for the same scope. Let that call drain without using its result.
      const previous = waits.get(watchKey)
      if (previous) await previous.catch(() => undefined)
      while (current()) {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          break
        }
        try {
          const pending = scopeEncrypted
            ? conn.api.encryptedWait(watchWorkspaceId, watchScopeId)
            : conn.api.sessionsWait(watchWorkspaceId, watchScopeId)
          waits.set(watchKey, pending)
          const res = await pending.finally(() => {
            if (waits.get(watchKey) === pending) waits.delete(watchKey)
          })
          if (!current()) return
          if (res.changed && !scopeEncrypted) {
            // A binding may no longer be visible. Retire old rows before
            // requesting an authorized first page. Never replay an input.
            updateSessionPage(emptyBoundedListPage())
            await loadSessionsPage('first')
            return
          }
          if (res.changed) {
            // Unlike `historyWait.changed`, `encryptedWait.changed` may signal
            // revocation: wipe all drafts/tickets and close the encrypted scope.
            const activeHistory = historyRef.current
            guardRef.current.nextScope()
            clearAllInMemoryDrafts()
            setEncryptedStatus(null)
            clearScopeState()
            closeActiveHistoryBestEffort(conn.api, activeHistory)
            closeActiveScopeBestEffort(conn.api, watchScopeId)
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
              await refreshEncryptedStatus(watchWorkspaceId, watchToken, true)
            }
            return
          }
        } catch (reason) {
          if (!current()) return
          const code = normalizeCloudError(reason)
          if (!scopeEncrypted) {
            if (isRevocationError(code)) {
              await handleScopedRevocationOrStale(code, {
                workspaceId: watchWorkspaceId,
                encrypted: false
              })
            } else {
              // No proof of continued access. Release the view and keep
              // unresolved drafts only in memory for a verified reopen.
              guardRef.current.nextScope()
              clearScopeState()
              closeActiveScopeBestEffort(conn.api, watchScopeId)
              setError(code)
            }
            return
          }
          const activeHistory = historyRef.current
          guardRef.current.nextScope()
          clearAllInMemoryDrafts()
          setEncryptedStatus(null)
          clearScopeState()
          closeActiveHistoryBestEffort(conn.api, activeHistory)
          closeActiveScopeBestEffort(conn.api, watchScopeId)
          if (code === 'unauthorized') {
            revokeAndClear('revoked', code)
          } else {
            // Keep the original non-unauthorized error (`stale`/`closed`/etc.) and
            // query `encryptedStatus` so device revocation surfaces `accessLost`/
            // `missingBinding` instead of hiding behind `disconnected` with null status.
            setError(code)
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
              await refreshEncryptedStatus(watchWorkspaceId, watchToken, true)
            }
          }
          return
        }
      }
    }

    void observe()
    return () => {
      cancelled = true
    }
  }, [
    clearAllInMemoryDrafts,
    clearScopeState,
    closeActiveHistoryBestEffort,
    closeActiveScopeBestEffort,
    handleScopedRevocationOrStale,
    linkPhase,
    loadSessionsPage,
    refreshEncryptedStatus,
    revokeAndClear,
    scopeEncrypted,
    scopePaused,
    scopeId,
    selectedId,
    updateSessionPage,
    watchList
  ])

  const handleCloseHistory = useCallback(() => {
    const conn = connRef.current
    const active = historyRef.current
    cancelBusyRetry()
    guardRef.current.nextHistory()
    setSelectedSessionId(null)
    clearHistoryState()
    closeActiveHistoryBestEffort(conn?.api, active)
  }, [cancelBusyRetry, clearHistoryState, closeActiveHistoryBestEffort])

  const pairingCall = useCallback(async (data: unknown): Promise<unknown> => {
    const conn = connRef.current
    if (!conn?.send) throw new Error('closed')
    if (
      typeof data !== 'object' ||
      data === null ||
      Array.isArray(data) ||
      typeof (data as { op?: unknown }).op !== 'string' ||
      !PAIRING_OPS.has((data as { op: string }).op)
    ) {
      throw new Error('invalidRequest')
    }
    return await conn.send(data as CloudRequest)
  }, [])

  const accountCall = useCallback(async (data: unknown): Promise<unknown> => {
    const conn = connRef.current
    if (!conn?.send) throw new Error('closed')
    if (
      typeof data !== 'object' ||
      data === null ||
      Array.isArray(data) ||
      typeof (data as { op?: unknown }).op !== 'string' ||
      !ACCOUNT_OPS.has((data as { op: string }).op)
    ) {
      throw new Error('invalidRequest')
    }
    return await conn.send(data as CloudRequest)
  }, [])

  const handleCloseSessions = useCallback(() => {
    const conn = connRef.current
    const activeScope = scopeIdRef.current
    const activeHistory = historyRef.current
    guardRef.current.nextScope()
    clearScopeState()
    closeActiveHistoryBestEffort(conn?.api, activeHistory)
    closeActiveScopeBestEffort(conn?.api, activeScope)
  }, [clearScopeState, closeActiveHistoryBestEffort, closeActiveScopeBestEffort])

  const selectedWorkspace = workspaces.find((item) => item.workspaceId === selectedId) ?? null
  // The host creates a second product window, not another daemon. Cloud
  // windows start at their own directory and never inherit a read grant.
  const openWindow = async (workspace: string, scope: string) => {
    if (!window.ipc || scopeIdRef.current !== scope || openingWindow === scope) return
    setOpeningWindow(scope)
    try {
      await window.ipc.invoke('app.openWindow', { workspace })
    } catch {
      if (scopeIdRef.current === scope) setError(text.windowFailed)
    } finally {
      setOpeningWindow((active) => (active === scope ? null : active))
    }
  }
  const loadDirectoryPage = (opts: Parameters<typeof requestDirectoryPage>[0]) =>
    requestDirectoryPage(opts, {
      workspaceId: selectedId,
      encrypted: scopeEncrypted || selectedWorkspace?.mode === 'encrypted'
    })
  const isVerified = linkPhase === 'connected' && account?.account === 'verified'
  const canOpenEncrypted = encryptedStatus?.state === 'ready' || encryptedStatus?.state === 'locked'
  const canComposePlain = !scopeEncrypted && selectedWorkspace?.mode !== 'encrypted'
  const canComposeEncrypted = scopeEncrypted && selectedWorkspace?.mode === 'encrypted'
  const canShowComposer =
    (canComposePlain || canComposeEncrypted) &&
    isVerified &&
    Boolean(selectedId && scopeId && selectedSessionId && historyId && connRef.current?.send)
  const activeComposeEncrypted = canComposeEncrypted

  const hasSelectedPendingCreate =
    selectedWorkspace !== null && pendingCreateRef.current.has(selectedWorkspace.workspaceId)
  const canCreatePlain =
    selectedWorkspace !== null &&
    canComposePlain &&
    isVerified &&
    Boolean(scopeId && connRef.current?.send)
  const canCreateWritable =
    canCreatePlain && wsStatus?.access === 'authorized' && Boolean(wsStatus.actions.open)
  const canRenderCreateReceipt = hasSelectedPendingCreate && canCreatePlain

  const statusTone: 'ok' | 'warn' | 'error' =
    linkPhase === 'revoked' || error !== null
      ? 'error'
      : isVerified && account?.directory === 'ready'
        ? 'ok'
        : 'warn'

  const directoryNote = !account
    ? ''
    : account.account === 'signedOut'
      ? text.signedOut
      : account.account === 'unverified'
        ? text.unverifiedAccount
        : account.directory === 'ready'
          ? text.directoryReady
          : account.directory === 'expired'
            ? text.directoryExpired
            : account.directory === 'checking'
              ? text.directoryChecking
              : account.directory === 'unavailable'
                ? text.directoryUnavailable
                : text.directoryIdle

  return (
    <main className="nxc-shell" aria-label={text.title}>
      <header className="nxc-header">
        <div className="nxc-title-group">
          <h1 className="nxc-title">{text.title}</h1>
          <span className="nxc-badge">
            {selectedWorkspace?.mode === 'encrypted' ? text.encryptedBadge : text.hostGated}
          </span>
        </div>
        <div className="nxc-header-actions">
          <CloudAccount
            accountState={linkPhase === 'connected' ? (account?.account ?? null) : null}
            locale={locale ?? detectLocale()}
            onClear={handleAuthClear}
            onReconnect={() => {
              authPendingRef.current = false
              setAuthPending(false)
              void establishConnection(true)
            }}
          />
          {isVerified && !scopePaused && connRef.current?.send ? (
            <CloudAccountDetails
              key={`${identityEpochRef.current}\0${selectedWorkspace?.workspaceId ?? ''}`}
              workspaceId={selectedWorkspace?.workspaceId ?? null}
              call={accountCall}
              locale={locale ?? detectLocale()}
              onRevoked={(code) => {
                revokeAndClear(code === 'unauthorized' ? 'revoked' : 'disconnected', code)
              }}
            />
          ) : null}
          <button
            type="button"
            className="nxc-btn"
            disabled={!isVerified || dirLoading}
            onClick={() => void loadDirectoryPage({ refresh: true })}
          >
            {workspaces.length === 0 ? text.loadDir : text.refresh}
          </button>
          <button
            type="button"
            className="nxc-btn nxc-btn-primary"
            disabled={authPending || linkPhase === 'connecting'}
            onClick={() => void establishConnection(true)}
          >
            {text.reconnect}
          </button>
        </div>
      </header>

      <section
        className="nxc-status-bar"
        data-testid="next-cloud-status"
        data-account={account?.account ?? 'unknown'}
        data-link={linkPhase}
        role="status"
        aria-live="polite"
      >
        <span className="nxc-badge" data-tone={statusTone}>
          {linkPhase === 'connecting'
            ? text.connecting
            : linkPhase === 'connected'
              ? text.connected
              : linkPhase === 'revoked'
                ? text.revoked
                : text.disconnected}
        </span>
        {directoryNote ? <span className="nxc-status-note">{directoryNote}</span> : null}
        {notice ? <span className="nxc-status-note">{notice}</span> : null}
      </section>

      {error ? (
        <div className="nxc-banner" data-tone="error" role="alert">
          {text.errPrefix}: {error}
        </div>
      ) : null}

      <div className="nxc-grid">
        <aside className="nxc-pane nxc-pane-dir" aria-label={text.workspaces}>
          <div className="nxc-pane-head">
            <h2 className="nxc-pane-title">{text.workspaces}</h2>
            {dirLoading ? <span className="nxc-status-note">{text.loading}</span> : null}
          </div>
          <div className="nxc-list" aria-busy={dirLoading}>
            {workspaces.length === 0 ? (
              <div className="nxc-empty">
                {account?.account === 'signedOut'
                  ? text.signedOut
                  : account?.account === 'unverified'
                    ? text.unverifiedAccount
                    : text.emptyDir}
              </div>
            ) : (
              workspaces.map((item) => (
                <button
                  key={item.workspaceId}
                  type="button"
                  className="nxc-workspace"
                  data-testid="next-cloud-workspace"
                  data-workspace-id={item.workspaceId}
                  data-mode={item.mode}
                  aria-current={item.workspaceId === selectedId ? 'true' : undefined}
                  onClick={() => void selectWorkspace(item)}
                >
                  <span className="nxc-workspace-name" title={item.name}>
                    {item.name}
                  </span>
                  <span
                    className="nxc-badge"
                    data-tone={item.mode === 'encrypted' ? 'warn' : undefined}
                  >
                    {item.mode === 'encrypted' ? text.encryptedBadge : text.modeUnverified}
                  </span>
                </button>
              ))
            )}
          </div>
          {dirCursor ||
          dirPrevCursor ||
          dirPage.pageNumber > 1 ||
          dirPage.truncated ||
          dirPage.stalled ? (
            <div
              className="nxc-foot"
              data-testid="next-cloud-dir-pager"
              data-page={dirPage.pageNumber}
              data-has-prev={canLoadPreviousBoundedListPage(dirPage) ? 'true' : 'false'}
              data-has-next={canLoadNextBoundedListPage(dirPage) ? 'true' : 'false'}
            >
              <div className="nxc-detail-actions">
                <button
                  type="button"
                  className="nxc-btn"
                  disabled={dirLoading || !isVerified || !canResetBoundedListPage(dirPage)}
                  onClick={() => void loadDirectoryPage({ direction: 'first', refresh: false })}
                >
                  {text.firstPage}
                </button>
                <button
                  type="button"
                  className="nxc-btn"
                  disabled={dirLoading || !isVerified || !canLoadPreviousBoundedListPage(dirPage)}
                  onClick={() => void loadDirectoryPage({ direction: 'prev' })}
                >
                  {text.prevPage}
                </button>
                {dirCursor ? (
                  <button
                    type="button"
                    className="nxc-btn"
                    disabled={dirLoading || !isVerified}
                    onClick={() => void loadDirectoryPage({ direction: 'next' })}
                  >
                    {text.loadMore}
                  </button>
                ) : null}
              </div>
              {dirPage.truncated ? (
                <span className="nxc-status-note">{text.truncatedList}</span>
              ) : dirPage.stalled ? (
                <span className="nxc-status-note">{text.stalledList}</span>
              ) : null}
            </div>
          ) : null}
        </aside>

        <section className="nxc-pane" aria-label={text.sessions}>
          <div className="nxc-pane-head">
            <h2 className="nxc-pane-title">
              {selectedWorkspace ? selectedWorkspace.name : text.sessions}
            </h2>
            {scopeId ? <span className="nxc-badge">{text.readOnly}</span> : null}
          </div>

          {!selectedWorkspace ? (
            <div className="nxc-empty">{text.selectWorkspace}</div>
          ) : (
            <>
              <div className="nxc-detail">
                <div className="nxc-detail-meta">
                  {selectedWorkspace.mode === 'encrypted' ? (
                    encryptedStatus ? (
                      <>
                        <span
                          className="nxc-badge"
                          data-testid="next-cloud-encrypted-status"
                          data-state={encryptedStatus.state}
                          data-tone={encryptedStatus.state === 'ready' ? 'ok' : 'warn'}
                        >
                          {text.encryptedBadge}
                        </span>
                        <span className="nxc-status-note">
                          {text.encryptedStateLabel[encryptedStatus.state]}
                        </span>
                        {scopeId && !historyAvailable ? (
                          <span className="nxc-status-note">{text.historyUnavailable}</span>
                        ) : null}
                      </>
                    ) : (
                      <span className="nxc-status-note">{text.loading}</span>
                    )
                  ) : wsStatus?.reason === 'encrypted' ? (
                    <span className="nxc-badge" data-tone="warn">
                      {text.encrypted}
                    </span>
                  ) : wsStatus ? (
                    <>
                      <span
                        className="nxc-badge"
                        data-tone={wsStatus.access === 'authorized' ? 'ok' : 'warn'}
                      >
                        {wsStatus.access === 'authorized' ? text.authorized : text.unauthorized}
                      </span>
                      <span className="nxc-status-note">{text.reasonLabel[wsStatus.reason]}</span>
                    </>
                  ) : (
                    <span className="nxc-status-note">{text.loading}</span>
                  )}
                </div>
                <div className="nxc-detail-actions">
                  {selectedWorkspace.mode === 'encrypted' ? (
                    <>
                      <button
                        type="button"
                        className="nxc-btn"
                        disabled={wsBusy || receiveBusy}
                        onClick={() => void handleCheckEncryptedStatus()}
                      >
                        {wsBusy ? text.loading : text.checkEncryptedStatus}
                      </button>
                      {!scopeId &&
                      encryptedStatus?.state === 'keysPending' &&
                      linkPhase === 'connected' &&
                      account?.account === 'verified' &&
                      account.directory === 'ready' ? (
                        <button
                          type="button"
                          className="nxc-btn nxc-btn-primary"
                          data-testid="next-cloud-encrypted-receive"
                          disabled={receiveBusy || wsBusy || sessionsLoading}
                          onClick={() => void handleEncryptedReceive()}
                        >
                          {receiveBusy ? text.receivingEncryptedKeys : text.receiveEncryptedKeys}
                        </button>
                      ) : null}
                      {scopeId ? (
                        <button type="button" className="nxc-btn" onClick={handleCloseSessions}>
                          {text.closeSessions}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="nxc-btn nxc-btn-primary"
                          data-testid="next-cloud-encrypted-open"
                          disabled={sessionsLoading || receiveBusy || !canOpenEncrypted}
                          onClick={() => void handleOpenEncryptedSessions()}
                        >
                          {text.openEncrypted}
                        </button>
                      )}
                      {isVerified &&
                        connRef.current?.send &&
                        (scopeId && scopeEncrypted ? (
                          <CloudPairing
                            key={`${selectedWorkspace.workspaceId}\0${scopeId}`}
                            workspaceId={selectedWorkspace.workspaceId}
                            scopeId={scopeId}
                            call={pairingCall}
                            locale={locale ?? detectLocale()}
                            onJoined={() => {}}
                          />
                        ) : !scopeId &&
                          encryptedStatus &&
                          (encryptedStatus.state === 'missingBinding' ||
                            encryptedStatus.state === 'keysPending' ||
                            encryptedStatus.state === 'locked') ? (
                          <CloudPairing
                            key={`${selectedWorkspace.workspaceId}\0unpaired`}
                            workspaceId={selectedWorkspace.workspaceId}
                            call={pairingCall}
                            locale={locale ?? detectLocale()}
                            onJoined={() => void handleCheckEncryptedStatus()}
                          />
                        ) : null)}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="nxc-btn"
                        disabled={wsBusy || wsStatus?.actions.reconnect === false}
                        onClick={() => void handleVerifyAccess()}
                      >
                        {wsBusy ? text.checkingAccess : text.checkAccess}
                      </button>
                      {scopeId &&
                      !scopeEncrypted &&
                      wsStatus?.access === 'authorized' &&
                      wsStatus.actions.open ? (
                        <>
                          <button
                            type="button"
                            className="nxc-btn"
                            data-testid="next-cloud-create-toggle"
                            onClick={() => setShowCreate((open) => !open)}
                          >
                            {showCreate ||
                            pendingCreateRef.current.has(selectedWorkspace.workspaceId)
                              ? text.closeCreate
                              : text.newConversation}
                          </button>
                          {window.ipc &&
                          /^[a-zA-Z0-9_-]{1,128}$/.test(selectedWorkspace.workspaceId) ? (
                            <button
                              type="button"
                              className="nxc-btn"
                              data-testid="next-cloud-new-window"
                              disabled={openingWindow === scopeId}
                              onClick={() =>
                                void openWindow(selectedWorkspace.workspaceId, scopeId)
                              }
                            >
                              {text.newWindow}
                            </button>
                          ) : null}
                        </>
                      ) : null}
                      {scopeId ? (
                        <button type="button" className="nxc-btn" onClick={handleCloseSessions}>
                          {text.closeSessions}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="nxc-btn nxc-btn-primary"
                          disabled={sessionsLoading || !wsStatus?.actions.open}
                          onClick={() => void handleOpenSessions()}
                        >
                          {text.openSessions}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>

              <div className="nxc-workspace-body">
                <div className="nxc-session-pane">
                  {hasSelectedPendingCreate &&
                  !canRenderCreateReceipt &&
                  selectedWorkspace.mode !== 'encrypted' ? (
                    <div
                      className="nxc-composer-banner"
                      data-testid="next-cloud-create-pending-hint"
                      data-tone="warn"
                      role="status"
                    >
                      <span>{text.pendingCreateHint}</span>
                    </div>
                  ) : null}
                  {scopeId &&
                  connRef.current?.send &&
                  ((canCreateWritable && showCreate) || canRenderCreateReceipt) ? (
                    <CloudCreate
                      key={selectedWorkspace.workspaceId}
                      call={connRef.current.send}
                      scope={{ workspaceId: selectedWorkspace.workspaceId, scopeId }}
                      writable={canCreateWritable}
                      sameAccountAndDeployment={isVerified}
                      locale={locale ?? detectLocale()}
                      draft={createDraftsRef.current.get(selectedWorkspace.workspaceId) ?? ''}
                      onDraftChange={(nextText) => {
                        const key = selectedWorkspace.workspaceId
                        if (nextText) createDraftsRef.current.set(key, nextText)
                        else createDraftsRef.current.delete(key)
                        setComposerTick((n) => n + 1)
                      }}
                      pending={pendingCreateRef.current.get(selectedWorkspace.workspaceId) ?? null}
                      onPendingChange={(nextPending) => {
                        const key = selectedWorkspace.workspaceId
                        if (nextPending) pendingCreateRef.current.set(key, nextPending)
                        else pendingCreateRef.current.delete(key)
                        setComposerTick((n) => n + 1)
                      }}
                      identityEpoch={identityEpochRef.current}
                      onTicketOutcome={handleCreateTicketOutcome}
                      onCreated={(sessionId) => {
                        if (
                          !connRef.current ||
                          !selectedId ||
                          scopeIdRef.current !== scopeId ||
                          encryptedScopeRef.current !== null ||
                          selectedId !== selectedWorkspace.workspaceId ||
                          wsStatus?.access !== 'authorized' ||
                          !wsStatus.actions.open
                        ) {
                          return
                        }
                        setShowCreate(false)
                        void loadHistory(selectedId, scopeId, sessionId, 'tail')
                      }}
                    />
                  ) : null}
                  <div className="nxc-list" aria-busy={sessionsLoading}>
                    {sessions.length === 0 ? (
                      <div className="nxc-empty">
                        {sessionsLoading
                          ? text.loading
                          : scopeId
                            ? text.emptySessions
                            : text.selectWorkspace}
                      </div>
                    ) : (
                      sessions.map((item) => (
                        <button
                          key={item.sessionId}
                          type="button"
                          className="nxc-session"
                          data-testid="next-cloud-session"
                          data-session-id={item.sessionId}
                          data-encrypted={scopeEncrypted ? 'true' : undefined}
                          aria-current={item.sessionId === selectedSessionId ? 'true' : undefined}
                          disabled={!scopeId || (scopeEncrypted && !historyAvailable)}
                          onClick={() => {
                            if (selectedId && scopeId && (!scopeEncrypted || historyAvailable)) {
                              void loadHistory(selectedId, scopeId, item.sessionId, 'tail')
                            }
                          }}
                        >
                          <span className="nxc-session-title" title={item.title}>
                            {item.title}
                          </span>
                          <span className="nxc-badge">{text.readOnly}</span>
                        </button>
                      ))
                    )}
                  </div>

                  {sessionCursor ||
                  sessionPrevCursor ||
                  sessionPage.pageNumber > 1 ||
                  sessionPage.truncated ||
                  sessionPage.stalled ? (
                    <div
                      className="nxc-foot"
                      data-testid="next-cloud-session-pager"
                      data-page={sessionPage.pageNumber}
                      data-has-prev={canLoadPreviousBoundedListPage(sessionPage) ? 'true' : 'false'}
                      data-has-next={canLoadNextBoundedListPage(sessionPage) ? 'true' : 'false'}
                    >
                      <div className="nxc-detail-actions">
                        <button
                          type="button"
                          className="nxc-btn"
                          disabled={
                            sessionsLoading || !scopeId || !canResetBoundedListPage(sessionPage)
                          }
                          onClick={() => void loadSessionsPage('first')}
                        >
                          {text.firstPage}
                        </button>
                        <button
                          type="button"
                          className="nxc-btn"
                          disabled={
                            sessionsLoading ||
                            !scopeId ||
                            !canLoadPreviousBoundedListPage(sessionPage)
                          }
                          onClick={() => void loadSessionsPage('prev')}
                        >
                          {text.prevPage}
                        </button>
                        {sessionCursor ? (
                          <button
                            type="button"
                            className="nxc-btn"
                            disabled={sessionsLoading || !scopeId}
                            onClick={() => void loadSessionsPage('next')}
                          >
                            {text.loadMore}
                          </button>
                        ) : null}
                      </div>
                      {sessionPage.truncated ? (
                        <span className="nxc-status-note">{text.truncatedList}</span>
                      ) : sessionPage.stalled ? (
                        <span className="nxc-status-note">{text.stalledList}</span>
                      ) : null}
                    </div>
                  ) : null}
                </div>

                {scopeId && selectedSessionId ? (
                  <section
                    className="nxc-history-pane"
                    data-testid="next-cloud-history"
                    data-session-id={selectedSessionId}
                    data-history-id={historyId ?? ''}
                    aria-label={text.history}
                  >
                    <div className="nxc-pane-head">
                      <h3 className="nxc-pane-title">{text.history}</h3>
                      <div className="nxc-detail-actions">
                        <button
                          type="button"
                          className="nxc-btn"
                          disabled={historyLoading || !selectedId || !scopeId}
                          onClick={() => {
                            if (selectedId && scopeId && selectedSessionId) {
                              void loadHistory(selectedId, scopeId, selectedSessionId, 'tail')
                            }
                          }}
                        >
                          {text.latest}
                        </button>
                        <button type="button" className="nxc-btn" onClick={handleCloseHistory}>
                          {text.closeHistory}
                        </button>
                      </div>
                    </div>

                    {historyError ? (
                      <div className="nxc-banner" data-tone="error" role="alert">
                        {text.errPrefix}: {historyError}
                      </div>
                    ) : null}

                    <div className="nxc-list" aria-busy={historyLoading}>
                      {!historyPage || historyPage.items.length === 0 ? (
                        <div className="nxc-empty">
                          {historyLoading
                            ? text.loading
                            : historyPage &&
                                (historyPage.before !== null || historyPage.after !== null)
                              ? text.partialEmpty
                              : historyPage?.coverage === 'partial'
                                ? text.partialEnded
                                : text.noMessages}
                        </div>
                      ) : (
                        historyPage.items.map((row) => {
                          const detail = row.detail
                          const roleLabel =
                            detail?.kind === 'message'
                              ? detail.role === 'user'
                                ? text.roleUser
                                : detail.role === 'assistant'
                                  ? text.roleAssistant
                                  : detail.role === 'system'
                                    ? text.roleSystem
                                    : detail.role
                              : null
                          return (
                            <article
                              key={row.id}
                              className="nxc-message"
                              data-testid="next-cloud-message"
                              data-message-id={row.id}
                              data-role={detail?.kind === 'message' ? detail.role : 'unavailable'}
                            >
                              <div className="nxc-message-head">
                                {roleLabel ? (
                                  <span className="nxc-message-role">{roleLabel}</span>
                                ) : (
                                  <span className="nxc-status-note">{text.messageUnavailable}</span>
                                )}
                                {detail?.kind === 'message' && detail.truncated ? (
                                  <span className="nxc-badge" data-tone="warn">
                                    {text.truncated}
                                  </span>
                                ) : null}
                              </div>
                              <div className="nxc-message-body">
                                {detail?.kind === 'unavailable'
                                  ? text.messageUnavailable
                                  : row.body}
                              </div>
                            </article>
                          )
                        })
                      )}
                    </div>

                    {historyPage && (historyPage.before !== null || historyPage.after !== null) ? (
                      <div className="nxc-foot">
                        <button
                          type="button"
                          className="nxc-btn"
                          disabled={historyLoading || historyPage.before === null}
                          onClick={() => {
                            if (selectedId && scopeId && selectedSessionId && historyPage.before) {
                              void loadHistory(selectedId, scopeId, selectedSessionId, {
                                before: historyPage.before
                              })
                            }
                          }}
                        >
                          {historyProgress === 'before' ? text.continueOlder : text.older}
                        </button>
                        <button
                          type="button"
                          className="nxc-btn"
                          disabled={historyLoading || historyPage.after === null}
                          onClick={() => {
                            if (selectedId && scopeId && selectedSessionId && historyPage.after) {
                              void loadHistory(selectedId, scopeId, selectedSessionId, {
                                after: historyPage.after
                              })
                            }
                          }}
                        >
                          {historyProgress === 'after' ? text.continueNewer : text.newer}
                        </button>
                      </div>
                    ) : null}

                    {canShowComposer &&
                    selectedId &&
                    scopeId &&
                    selectedSessionId &&
                    historyId &&
                    connRef.current?.send ? (
                      <CloudComposer
                        key={composerStorageKey(
                          selectedId,
                          selectedSessionId,
                          activeComposeEncrypted
                        )}
                        call={connRef.current.send}
                        handle={{
                          workspaceId: selectedId,
                          scopeId,
                          sessionId: selectedSessionId,
                          historyId
                        }}
                        locale={locale ?? detectLocale()}
                        draft={
                          draftsRef.current.get(
                            composerStorageKey(
                              selectedId,
                              selectedSessionId,
                              activeComposeEncrypted
                            )
                          ) ?? ''
                        }
                        onDraftChange={(nextText) => {
                          const key = composerStorageKey(
                            selectedId,
                            selectedSessionId,
                            activeComposeEncrypted
                          )
                          if (nextText) draftsRef.current.set(key, nextText)
                          else draftsRef.current.delete(key)
                          setComposerTick((n) => n + 1)
                        }}
                        pending={
                          pendingRef.current.get(
                            composerStorageKey(
                              selectedId,
                              selectedSessionId,
                              activeComposeEncrypted
                            )
                          ) ?? null
                        }
                        onPendingChange={(nextPending) => {
                          const key = composerStorageKey(
                            selectedId,
                            selectedSessionId,
                            activeComposeEncrypted
                          )
                          if (nextPending) pendingRef.current.set(key, nextPending)
                          else pendingRef.current.delete(key)
                          setComposerTick((n) => n + 1)
                        }}
                        identityEpoch={identityEpochRef.current}
                        onTicketOutcome={(epoch, wsId, ticket, outcome) =>
                          handleTicketOutcome(epoch, wsId, activeComposeEncrypted, ticket, outcome)
                        }
                        onAuthRevoked={(code) => {
                          clearAllInMemoryDrafts()
                          revokeAndClear('revoked', code)
                        }}
                        onRefreshHistory={() => {
                          void loadHistory(selectedId, scopeId, selectedSessionId, 'tail')
                        }}
                      />
                    ) : null}
                  </section>
                ) : null}
              </div>
            </>
          )}
        </section>
      </div>
    </main>
  )
}

function DesktopNextCloud() {
  useEffect(() => {
    void window.ipc?.invoke('app.notifyRendererMounted').catch((error: unknown) => {
      console.warn('Could not report Desktop cloud mount', error)
    })
  }, [])
  return <CloudEntry />
}

export function mountCloudEntry(rootElement?: HTMLElement | null): void {
  const target =
    rootElement ?? (typeof document !== 'undefined' ? document.getElementById('root') : null)
  if (!target) throw new Error('Missing #root element.')
  if (target.dataset.nxcMounted === '1') return
  target.dataset.nxcMounted = '1'
  createRoot(target).render(
    <StrictMode>
      <DesktopNextCloud />
    </StrictMode>
  )
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('root')
  if (root && !root.dataset.nxcMounted) {
    mountCloudEntry(root)
  }
}
