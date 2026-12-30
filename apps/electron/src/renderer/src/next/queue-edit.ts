/**
 * Pure helpers and strict wire validators for `nextQueue` edit actions
 * (`editStart`, `editSave`, `editCancel`).
 */

export const QUEUE_EDIT_MAX_TEXT_BYTES = 32_768
export const QUEUE_EDIT_MAX_ID_BYTES = 256
export const QUEUE_PREVIEW_MAX_BYTES = 256

const VERSION_HEX_RE = /^[0-9a-f]{64}$/
const textEncoder = new TextEncoder()

export interface QueueEditStartResult {
  queueItemId: string
  inputId: string
  text: string
  paused: boolean
  editing: true
  editingStartedAt: number
  editToken: string
  version: string
  hasAttachments: boolean
}

export interface QueueEditSaveResult {
  queueItemId: string
  inputId: string
  text: string
  paused: boolean
  editing: false
  version: string
  hasAttachments: boolean
}

export interface QueueEditCancelResult {
  queueItemId: string
  inputId: string
  paused: boolean
  editing: false
  version: string
}

export type QueueEditLockState = 'held' | 'stale' | 'unconfirmed' | 'error'

export interface QueueEditSession {
  queueItemId: string
  inputId: string
  originalText: string
  draftText: string
  paused: boolean
  hasAttachments: boolean
  editingStartedAt: number
  editToken: string | null
  expectedVersion: string
  lockState: QueueEditLockState
  message: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length
}

export function isValidQueueId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(value) &&
    utf8ByteLength(value) <= QUEUE_EDIT_MAX_ID_BYTES
  )
}

export function isValidQueueVersion(value: unknown): value is string {
  return typeof value === 'string' && VERSION_HEX_RE.test(value)
}

export function validateQueueEditText(
  text: string,
  hasAttachments: boolean
): { ok: true; bytes: number } | { ok: false; reason: 'empty' | 'tooLarge'; bytes: number } {
  const bytes = utf8ByteLength(text)
  if (bytes > QUEUE_EDIT_MAX_TEXT_BYTES) {
    return { ok: false, reason: 'tooLarge', bytes }
  }
  if (!hasAttachments && text.trim().length === 0) {
    return { ok: false, reason: 'empty', bytes }
  }
  return { ok: true, bytes }
}

/** Builds a UTF-8 safe preview without splitting surrogate pairs or multi-byte characters. */
export function buildQueueEditPreview(
  text: string,
  maxBytes = QUEUE_PREVIEW_MAX_BYTES
): { text: string; truncated: boolean } {
  const cap = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : QUEUE_PREVIEW_MAX_BYTES
  let bytes = 0
  let out = ''
  for (const ch of text) {
    const size = utf8ByteLength(ch)
    if (bytes + size > cap) {
      return { text: out, truncated: true }
    }
    bytes += size
    out += ch
  }
  return { text: out, truncated: false }
}

export function parseQueueEditStartResult(
  raw: unknown,
  expected: { queueItemId: string; inputId: string }
): QueueEditStartResult | null {
  if (!isRecord(raw)) return null
  if (raw.queueItemId !== expected.queueItemId || raw.inputId !== expected.inputId) return null
  if (typeof raw.text !== 'string' || utf8ByteLength(raw.text) > QUEUE_EDIT_MAX_TEXT_BYTES) {
    return null
  }
  if (typeof raw.paused !== 'boolean' || raw.editing !== true) return null
  if (
    typeof raw.editingStartedAt !== 'number' ||
    !Number.isSafeInteger(raw.editingStartedAt) ||
    raw.editingStartedAt < 0
  ) {
    return null
  }
  if (!isValidQueueId(raw.editToken) || !isValidQueueVersion(raw.version)) return null
  if (typeof raw.hasAttachments !== 'boolean') return null
  // Return strictly allowlisted fields; never surface raw `acpSessionConfig`.
  return {
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    text: raw.text,
    paused: raw.paused,
    editing: true,
    editingStartedAt: raw.editingStartedAt,
    editToken: raw.editToken,
    version: raw.version,
    hasAttachments: raw.hasAttachments
  }
}

export function parseQueueEditSaveResult(
  raw: unknown,
  expected: { queueItemId: string; inputId: string }
): QueueEditSaveResult | null {
  if (!isRecord(raw)) return null
  if (raw.queueItemId !== expected.queueItemId || raw.inputId !== expected.inputId) return null
  if (typeof raw.text !== 'string' || utf8ByteLength(raw.text) > QUEUE_EDIT_MAX_TEXT_BYTES) {
    return null
  }
  if (typeof raw.paused !== 'boolean' || raw.editing !== false) return null
  if (!isValidQueueVersion(raw.version) || typeof raw.hasAttachments !== 'boolean') return null
  return {
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    text: raw.text,
    paused: raw.paused,
    editing: false,
    version: raw.version,
    hasAttachments: raw.hasAttachments
  }
}

export function parseQueueEditCancelResult(
  raw: unknown,
  expected: { queueItemId: string; inputId: string }
): QueueEditCancelResult | null {
  if (!isRecord(raw)) return null
  if (raw.queueItemId !== expected.queueItemId || raw.inputId !== expected.inputId) return null
  if (typeof raw.paused !== 'boolean' || raw.editing !== false) return null
  if (!isValidQueueVersion(raw.version)) return null
  return {
    queueItemId: raw.queueItemId,
    inputId: raw.inputId,
    paused: raw.paused,
    editing: false,
    version: raw.version
  }
}

export function isQueueBusyError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return /\bbusy\b/.test(msg)
}

export function isQueueStaleError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return /\bstale\b/.test(msg)
}

export function isQueueUnsupportedError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return /\bunsupported\b/.test(msg)
}

export function isQueueEditUnknownError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return /unconfirmed|unknown|timeout|timed out|closed|disconnect/.test(msg)
}

export function resolveEditStartError(
  err: unknown,
  qe: QueueEditCopy,
  detail: string
): { tone: 'warning' | 'error'; text: string } {
  if (isQueueUnsupportedError(err)) return { tone: 'warning', text: qe.unsupportedError }
  if (isQueueBusyError(err)) return { tone: 'warning', text: qe.busyError }
  if (isQueueStaleError(err)) return { tone: 'warning', text: qe.cancelStale }
  if (isQueueEditUnknownError(err)) return { tone: 'warning', text: qe.startUnknown }
  return { tone: 'error', text: `${qe.startFailed} (${detail})` }
}

export function resolveEditSaveFailure(
  current: QueueEditSession,
  err: unknown,
  qe: QueueEditCopy,
  detail: string
): { session: QueueEditSession; releaseLock: boolean; clearRowEditing: boolean } {
  if (isQueueStaleError(err)) {
    return {
      session: { ...current, editToken: null, lockState: 'stale', message: qe.staleLost },
      releaseLock: true,
      clearRowEditing: true
    }
  }
  if (isQueueEditUnknownError(err)) {
    return {
      session: { ...current, editToken: null, lockState: 'unconfirmed', message: qe.saveUnknown },
      releaseLock: true,
      clearRowEditing: false
    }
  }
  return {
    session: { ...current, message: `${qe.saveFailed} (${detail})` },
    releaseLock: false,
    clearRowEditing: false
  }
}

export function resolveEditCancelFailure(
  current: QueueEditSession,
  unsaved: boolean,
  err: unknown,
  qe: QueueEditCopy,
  detail: string
): {
  session: QueueEditSession | null
  notice: { tone: 'warning' | 'error'; text: string } | null
} {
  if (isQueueStaleError(err)) {
    return unsaved
      ? {
          session: {
            ...current,
            editToken: null,
            lockState: 'stale',
            message: qe.cancelStaleDraft
          },
          notice: null
        }
      : { session: null, notice: { tone: 'warning', text: qe.cancelStale } }
  }
  if (isQueueEditUnknownError(err)) {
    return unsaved
      ? {
          session: {
            ...current,
            editToken: null,
            lockState: 'unconfirmed',
            message: qe.cancelUnknownDraft
          },
          notice: null
        }
      : { session: null, notice: { tone: 'warning', text: qe.cancelUnknown } }
  }
  return {
    session: {
      ...current,
      editToken: null,
      lockState: 'error',
      message: `${qe.cancelFailed} (${detail})`
    },
    notice: null
  }
}

export function canSaveQueueEdit(edit: QueueEditSession | null): boolean {
  return Boolean(edit && edit.lockState === 'held' && edit.editToken && edit.expectedVersion)
}

export function hasUnsavedQueueEdit(edit: QueueEditSession | null): boolean {
  return Boolean(edit && edit.draftText !== edit.originalText)
}

const EDIT_EN = {
  edit: 'Edit',
  editingStart: 'Opening…',
  save: 'Save',
  saving: 'Saving…',
  cancel: 'Cancel',
  canceling: 'Canceling…',
  discard: 'Discard draft',
  close: 'Close',
  hasAttachments: 'Attachments preserved',
  emptyError: 'Draft text cannot be empty without attachments.',
  tooLargeError: (bytes: number) =>
    `Draft exceeds ${QUEUE_EDIT_MAX_TEXT_BYTES} UTF-8 bytes (${bytes}).`,
  busyError: 'This queued item is currently being edited elsewhere.',
  unsupportedError:
    'This queued item has structured blocks and can only be edited in its original client.',
  startUnknown: 'Edit lock outcome unconfirmed. Do not retry immediately; refresh queue to verify.',
  startFailed: 'Could not start editing queued item.',
  staleLost: 'Edit lock expired or item changed. Your draft is preserved below.',
  saveUnknown:
    'Save outcome unconfirmed. Do not resend; refresh queue to verify while your draft is preserved.',
  saveFailed: 'Could not save edit. Your draft is preserved.',
  cancelStale: 'Edit lock already ended. Refresh queue to verify.',
  cancelStaleDraft: 'Edit lock ended before closing. Your draft is preserved below.',
  cancelUnknown: 'Release outcome unconfirmed. Refresh queue to verify.',
  cancelUnknownDraft:
    'Release outcome unconfirmed. Your draft is preserved below; refresh to verify.',
  cancelFailed: 'Could not release edit lock.',
  disconnectedDraft: 'Disconnected. Your unsaved draft is preserved below.',
  collapsedDraft: 'Edit lock released when closed. Your unsaved draft is preserved below.',
  itemMissingDraft:
    'This queued item is no longer on the current page. Your draft is preserved below.',
  bytesLabel: (bytes: number) => `${bytes} / ${QUEUE_EDIT_MAX_TEXT_BYTES} B`
}

const EDIT_ZH: typeof EDIT_EN = {
  edit: '编辑',
  editingStart: '打开中…',
  save: '保存',
  saving: '保存中…',
  cancel: '取消',
  canceling: '取消中…',
  discard: '丢弃草稿',
  close: '关闭',
  hasAttachments: '保留已有附件',
  emptyError: '无附件时队列文本不能为空。',
  tooLargeError: (bytes: number) =>
    `文本超出 ${QUEUE_EDIT_MAX_TEXT_BYTES} UTF-8 字节上限（当前 ${bytes}）。`,
  busyError: '该队列项正在被编辑，请稍后再试。',
  unsupportedError: '该队列项包含引用或复杂块，仅可在原端编辑。',
  startUnknown: '获取编辑锁结果未确认，请勿立即重试，先刷新队列核实。',
  startFailed: '无法开始编辑队列项。',
  staleLost: '编辑锁已过期或条目已变化，已为你保留当前草稿。',
  saveUnknown: '保存结果未确认，请勿重发；已保留草稿，请刷新队列核实。',
  saveFailed: '保存失败，已为你保留当前草稿。',
  cancelStale: '编辑锁已结束，请刷新队列核实。',
  cancelStaleDraft: '关闭时编辑锁已结束，已为你保留当前草稿。',
  cancelUnknown: '释放编辑锁结果未确认，请刷新队列核实。',
  cancelUnknownDraft: '释放结果未确认，已保留草稿，请刷新队列核实。',
  cancelFailed: '释放编辑锁失败。',
  disconnectedDraft: '连接已断开，已保留未保存草稿。',
  collapsedDraft: '折叠时已释放编辑锁，已保留未保存草稿。',
  itemMissingDraft: '当前页已无该队列项或锁已释放，已保留未保存草稿。',
  bytesLabel: (bytes: number) => `${bytes} / ${QUEUE_EDIT_MAX_TEXT_BYTES} B`
}

export type QueueEditCopy = typeof EDIT_EN

export function getQueueEditCopy(copy: { send: string }): QueueEditCopy {
  return copy.send === '发送' ? EDIT_ZH : EDIT_EN
}
