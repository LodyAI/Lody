import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from 'electron'

const MAX_CONNECTION_ID_BYTES = 256
const MAX_ATTEMPT_ID_BYTES = 128
const MAX_WORKSPACE_ID_BYTES = 128
const MAX_DISPLAY_LABEL_BYTES = 256
const MAX_PAIRING_STRING_BYTES = 512
const MAX_VERIFICATION_CODE_BYTES = 64
const MAX_PAIRING_DIALOG_MS = 10 * 60 * 1000
const MAX_AWAITING_CONFIRM = 128
const MAX_SETTLED_ATTEMPTS = 512

type AwaitingConfirmEntry = {
  readonly connectionId: string
  readonly workspaceId: string
  readonly owner: WeakRef<BrowserWindow>
  readonly expiresAt: number
  readonly cleanup: () => void
}

const SHOW_KEYS = new Set([
  'kind',
  'connectionId',
  'attemptId',
  'workspaceId',
  'workspaceName',
  'expiresAt',
  'pairingString',
  'verificationCode'
])
const SCAN_KEYS = new Set([
  'kind',
  'connectionId',
  'attemptId',
  'workspaceId',
  'workspaceName',
  'expiresAt'
])
const CONFIRM_KEYS = new Set([
  'kind',
  'connectionId',
  'attemptId',
  'workspaceId',
  'workspaceName',
  'expiresAt',
  'deviceName',
  'verificationCode'
])

const ASCII_WHITESPACE_CTRL_RE = /[\t\n\v\f\r]+/gu
// Matches ASCII controls, C1 controls, bidi overrides/isolates/marks, and zero-width invisibles.
const UNSAFE_DISPLAY_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/gu
const WHITESPACE_RUN_RE = /\s+/gu

const textEncoder = new TextEncoder()

export type NextPersonalPairingShowParams = {
  kind: 'show'
  connectionId: string
  attemptId: string
  workspaceId: string
  workspaceName: string
  expiresAt: number
  pairingString: string
  verificationCode: string
}

export type NextPersonalPairingScanParams = {
  kind: 'scan'
  connectionId: string
  attemptId: string
  workspaceId: string
  workspaceName: string
  expiresAt: number
}

export type NextPersonalPairingConfirmParams = {
  kind: 'confirm'
  connectionId: string
  attemptId: string
  workspaceId: string
  workspaceName: string
  expiresAt: number
  deviceName: string
  verificationCode: string
}

export type NextPersonalPairingParams =
  | NextPersonalPairingShowParams
  | NextPersonalPairingScanParams
  | NextPersonalPairingConfirmParams

export type NextPersonalPairingResult =
  | { attemptId: string; action: 'shown' | 'cancel' }
  | { attemptId: string; action: 'scanned'; pairingString: string }
  | { attemptId: string; action: 'approve' | 'decline' | 'cancel' }

export interface NextPersonalPairingScanContext {
  readonly connectionId: string
  readonly attemptId: string
  readonly workspaceId: string
  readonly workspaceName: string
  readonly expiresAt: number
  readonly owner: BrowserWindow
  readonly signal: AbortSignal
}

export interface NextPersonalPairingOptions {
  /** Clock returning epoch milliseconds (injectable for deterministic tests). */
  now?: () => number
  /** Native message-box implementation (defaults to Electron's `dialog.showMessageBox`). */
  showMessageBox?: (
    owner: BrowserWindow,
    options: MessageBoxOptions
  ) => Promise<MessageBoxReturnValue>
  /**
   * Trusted main-process system entry for scanning or reading a pairing code.
   * Renderer input is forbidden. When omitted, `kind: 'scan'` is explicitly refused.
   */
  scanPairingString?: (context: NextPersonalPairingScanContext) => Promise<string | null>
}

function byteLength(raw: string): number {
  return textEncoder.encode(raw).byteLength
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) return false
  }
  return true
}

function isUnsafeCharPresent(raw: string): boolean {
  UNSAFE_DISPLAY_RE.lastIndex = 0
  return UNSAFE_DISPLAY_RE.test(raw)
}

function readStrictString(value: unknown, maxBytes: number): string | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value !== value.trim()) return null
  if (byteLength(value) > maxBytes) return null
  if (isUnsafeCharPresent(value)) return null
  return value
}

function sanitizeDisplayLabel(value: unknown, maxBytes: number, fallback: string): string | null {
  if (typeof value !== 'string' || byteLength(value) > maxBytes) return null
  const cleaned = value
    .replace(ASCII_WHITESPACE_CTRL_RE, ' ')
    .replace(UNSAFE_DISPLAY_RE, '')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim()
  return cleaned.length > 0 ? cleaned : fallback
}

function parseParams(params: unknown): NextPersonalPairingParams {
  if (!isPlainRecord(params)) throw new Error('pairing_invalid_request')
  const kind = params.kind
  if (kind !== 'show' && kind !== 'scan' && kind !== 'confirm') {
    throw new Error('pairing_invalid_request')
  }
  const allowed = kind === 'show' ? SHOW_KEYS : kind === 'scan' ? SCAN_KEYS : CONFIRM_KEYS
  if (!hasOnlyKeys(params, allowed)) throw new Error('pairing_invalid_request')

  const connectionId = readStrictString(params.connectionId, MAX_CONNECTION_ID_BYTES)
  const attemptId = readStrictString(params.attemptId, MAX_ATTEMPT_ID_BYTES)
  const workspaceId = readStrictString(params.workspaceId, MAX_WORKSPACE_ID_BYTES)
  const expiresAt = params.expiresAt
  if (
    !connectionId ||
    !attemptId ||
    !workspaceId ||
    typeof expiresAt !== 'number' ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  ) {
    throw new Error('pairing_invalid_request')
  }
  const workspaceName = sanitizeDisplayLabel(
    params.workspaceName,
    MAX_DISPLAY_LABEL_BYTES,
    workspaceId
  )
  if (!workspaceName) throw new Error('pairing_invalid_request')

  if (kind === 'scan') {
    return { kind, connectionId, attemptId, workspaceId, workspaceName, expiresAt }
  }

  const verificationCode = readStrictString(params.verificationCode, MAX_VERIFICATION_CODE_BYTES)
  if (!verificationCode) throw new Error('pairing_invalid_request')

  if (kind === 'show') {
    const pairingString = readStrictString(params.pairingString, MAX_PAIRING_STRING_BYTES)
    if (!pairingString) throw new Error('pairing_invalid_request')
    return {
      kind,
      connectionId,
      attemptId,
      workspaceId,
      workspaceName,
      expiresAt,
      pairingString,
      verificationCode
    }
  }

  const deviceName = sanitizeDisplayLabel(
    params.deviceName,
    MAX_DISPLAY_LABEL_BYTES,
    'Unknown device'
  )
  if (!deviceName) throw new Error('pairing_invalid_request')
  return {
    kind,
    connectionId,
    attemptId,
    workspaceId,
    workspaceName,
    expiresAt,
    deviceName,
    verificationCode
  }
}

function isOwnerAlive(owner: BrowserWindow): boolean {
  if (!owner || owner.isDestroyed()) return false
  const contents = owner.webContents
  return Boolean(contents && !contents.isDestroyed())
}

async function defaultShowMessageBox(
  owner: BrowserWindow,
  options: MessageBoxOptions
): Promise<MessageBoxReturnValue> {
  const { dialog } = await import('electron')
  return await dialog.showMessageBox(owner, options)
}

/**
 * Main-process handler for Rust DesktopHost reverse RPC `host/next-personal-pairing`.
 *
 * Security invariants:
 * - Always parents dialogs on the caller-resolved `owner` window (never focused window).
 * - Cancels and discards late results on window close, main-frame navigation/reload,
 *   renderer crash, abort signal, or expiry.
 * - Never sends pairing secrets to any renderer, clipboard, process argument, or log.
 * - Refuses `kind: 'scan'` unless a trusted main-process system entry is injected.
 */
export class NextPersonalPairing {
  private readonly now: () => number
  private readonly showMessageBox: (
    owner: BrowserWindow,
    options: MessageBoxOptions
  ) => Promise<MessageBoxReturnValue>
  private readonly scanPairingString?: (
    context: NextPersonalPairingScanContext
  ) => Promise<string | null>
  private readonly activeByOwner = new WeakSet<BrowserWindow>()
  private readonly activeAttempts = new Set<string>()
  private readonly awaitingConfirm = new Map<string, AwaitingConfirmEntry>()
  private readonly settledAttempts = new Set<string>()

  constructor(options: NextPersonalPairingOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.showMessageBox = options.showMessageBox ?? defaultShowMessageBox
    this.scanPairingString = options.scanPairingString
  }

  private recordSettled(attemptId: string): void {
    if (this.settledAttempts.size >= MAX_SETTLED_ATTEMPTS) {
      const oldest = this.settledAttempts.values().next().value
      if (oldest !== undefined) this.settledAttempts.delete(oldest)
    }
    this.settledAttempts.add(attemptId)
  }

  private retireAwaitingConfirm(attemptId: string): AwaitingConfirmEntry | undefined {
    const entry = this.awaitingConfirm.get(attemptId)
    if (!entry) return undefined
    this.awaitingConfirm.delete(attemptId)
    entry.cleanup()
    return entry
  }

  private holdAwaitingConfirm(
    parsed: NextPersonalPairingScanParams,
    owner: BrowserWindow,
    signal: AbortSignal
  ): void {
    if (this.awaitingConfirm.size >= MAX_AWAITING_CONFIRM) {
      const oldest = this.awaitingConfirm.keys().next().value
      if (oldest !== undefined) {
        this.retireAwaitingConfirm(oldest)
        this.recordSettled(oldest)
      }
    }
    const { attemptId, connectionId, workspaceId, expiresAt } = parsed
    const remainingMs = expiresAt - this.now()
    if (remainingMs <= 0 || !isOwnerAlive(owner) || signal.aborted) {
      this.recordSettled(attemptId)
      return
    }
    const contents = owner.webContents
    let cleaned = false
    const onNavigation = (
      _event: unknown,
      _url: string,
      isInPlace: boolean,
      isMainFrame: boolean
    ) => {
      if (isMainFrame && !isInPlace) invalidate()
    }
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(timer)
      owner.removeListener('closed', invalidate)
      contents.removeListener('destroyed', invalidate)
      contents.removeListener('render-process-gone', invalidate)
      contents.removeListener('did-start-navigation', onNavigation)
      signal.removeEventListener('abort', invalidate)
    }
    const invalidate = () => {
      if (this.awaitingConfirm.get(attemptId)?.cleanup === cleanup) {
        this.retireAwaitingConfirm(attemptId)
        this.recordSettled(attemptId)
      } else {
        cleanup()
      }
    }
    const waitMs = Math.min(remainingMs, MAX_PAIRING_DIALOG_MS)
    const timer = setTimeout(invalidate, waitMs)
    timer.unref?.()
    owner.once('closed', invalidate)
    contents.once('destroyed', invalidate)
    contents.once('render-process-gone', invalidate)
    contents.on('did-start-navigation', onNavigation)
    signal.addEventListener('abort', invalidate, { once: true })
    this.awaitingConfirm.set(attemptId, {
      connectionId,
      workspaceId,
      owner: new WeakRef(owner),
      expiresAt,
      cleanup
    })
  }

  async handle(
    params: unknown,
    owner: BrowserWindow,
    signal: AbortSignal
  ): Promise<NextPersonalPairingResult> {
    const parsed = parseParams(params)
    const { attemptId, expiresAt } = parsed

    if (!isOwnerAlive(owner)) throw new Error('pairing_window_unavailable')
    if (signal.aborted) throw new Error('pairing_aborted')
    const remainingMs = expiresAt - this.now()
    if (remainingMs <= 0) throw new Error('pairing_expired')
    if (this.activeByOwner.has(owner) || this.activeAttempts.has(attemptId)) {
      throw new Error('pairing_busy')
    }
    if (this.settledAttempts.has(attemptId)) throw new Error('pairing_replayed')

    if (parsed.kind === 'confirm') {
      const pending = this.retireAwaitingConfirm(attemptId)
      if (!pending) throw new Error('pairing_confirm_unsolicited')
      if (this.now() >= pending.expiresAt) {
        this.recordSettled(attemptId)
        throw new Error('pairing_expired')
      }
      if (
        pending.connectionId !== parsed.connectionId ||
        pending.workspaceId !== parsed.workspaceId ||
        pending.owner.deref() !== owner ||
        expiresAt > pending.expiresAt
      ) {
        this.recordSettled(attemptId)
        throw new Error('pairing_confirm_mismatch')
      }
    } else {
      if (this.awaitingConfirm.has(attemptId)) throw new Error('pairing_replayed')
      if (parsed.kind === 'scan' && !this.scanPairingString) {
        throw new Error('pairing_scan_unavailable')
      }
    }

    const contents = owner.webContents
    const controller = new AbortController()
    let invalidated = false
    let resolveInvalidated: (() => void) | undefined
    const cancelled = new Promise<{ attemptId: string; action: 'cancel' }>((resolve) => {
      resolveInvalidated = () => resolve({ attemptId, action: 'cancel' })
    })
    const invalidate = () => {
      if (invalidated) return
      invalidated = true
      controller.abort()
      resolveInvalidated?.()
    }
    const onNavigation = (
      _event: unknown,
      _url: string,
      isInPlace: boolean,
      isMainFrame: boolean
    ) => {
      if (isMainFrame && !isInPlace) invalidate()
    }

    const waitMs = Math.min(remainingMs, MAX_PAIRING_DIALOG_MS)
    const timer = setTimeout(invalidate, waitMs)
    timer.unref?.()
    owner.once('closed', invalidate)
    contents.once('destroyed', invalidate)
    contents.once('render-process-gone', invalidate)
    contents.on('did-start-navigation', onNavigation)
    signal.addEventListener('abort', invalidate, { once: true })

    this.activeByOwner.add(owner)
    this.activeAttempts.add(attemptId)

    const stillValid = () =>
      !invalidated && !signal.aborted && isOwnerAlive(owner) && this.now() < expiresAt

    const execute = async (): Promise<NextPersonalPairingResult> => {
      if (parsed.kind === 'show') {
        const result = await this.showMessageBox(owner, {
          type: 'info',
          title: 'Lody — Device pairing',
          message: 'Enter this pairing code on your other device',
          detail: [
            `Workspace: ${parsed.workspaceName}`,
            `Workspace ID: ${parsed.workspaceId}`,
            '',
            'Pairing code:',
            parsed.pairingString,
            '',
            'Verification code:',
            parsed.verificationCode,
            '',
            'This code is shown once. Cancel if you did not start this pairing.'
          ].join('\n'),
          buttons: ['Cancel', 'Done'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          signal: controller.signal
        })
        if (!stillValid()) return { attemptId, action: 'cancel' }
        return { attemptId, action: result.response === 1 ? 'shown' : 'cancel' }
      }

      if (parsed.kind === 'confirm') {
        const result = await this.showMessageBox(owner, {
          type: 'warning',
          title: 'Lody — Confirm device pairing',
          message: 'Approve access to this encrypted workspace?',
          detail: [
            `Workspace: ${parsed.workspaceName}`,
            `Workspace ID: ${parsed.workspaceId}`,
            `Device: ${parsed.deviceName}`,
            '',
            'Verification code:',
            parsed.verificationCode,
            '',
            'Approve only if the verification code matches your other device exactly.'
          ].join('\n'),
          buttons: ['Cancel', 'Decline', 'Approve'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          signal: controller.signal
        })
        if (!stillValid()) return { attemptId, action: 'cancel' }
        if (result.response === 2) return { attemptId, action: 'approve' }
        if (result.response === 1) return { attemptId, action: 'decline' }
        return { attemptId, action: 'cancel' }
      }

      const rawScanned = await this.scanPairingString!({
        connectionId: parsed.connectionId,
        attemptId,
        workspaceId: parsed.workspaceId,
        workspaceName: parsed.workspaceName,
        expiresAt,
        owner,
        signal: controller.signal
      })
      if (!stillValid() || rawScanned === null || rawScanned === undefined) {
        return { attemptId, action: 'cancel' }
      }
      const pairingString = readStrictString(rawScanned, MAX_PAIRING_STRING_BYTES)
      if (!pairingString) return { attemptId, action: 'cancel' }
      return { attemptId, action: 'scanned', pairingString }
    }

    let transitionToConfirm = false
    try {
      const work = execute()
      void work.catch(() => undefined)
      const reply = await Promise.race([work, cancelled])
      if (!stillValid()) {
        return { attemptId, action: 'cancel' }
      }
      if (parsed.kind === 'scan' && reply.action === 'scanned') {
        transitionToConfirm = true
      }
      return reply
    } catch {
      // Never propagate raw errors that could carry secret input or pairing material.
      return { attemptId, action: 'cancel' }
    } finally {
      clearTimeout(timer)
      owner.removeListener('closed', invalidate)
      contents.removeListener('destroyed', invalidate)
      contents.removeListener('render-process-gone', invalidate)
      contents.removeListener('did-start-navigation', onNavigation)
      signal.removeEventListener('abort', invalidate)
      this.activeByOwner.delete(owner)
      this.activeAttempts.delete(attemptId)
      if (transitionToConfirm && parsed.kind === 'scan') {
        this.holdAwaitingConfirm(parsed, owner, signal)
      } else {
        this.recordSettled(attemptId)
      }
    }
  }
}
