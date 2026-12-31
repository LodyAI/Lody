export const MAX_REWRITE_SESSION_ID_BYTES = 128
export const MAX_REWRITE_ID_BYTES = 256
export const MAX_REWRITE_PROMPT_BYTES = 32 * 1024

export type RewriteCall = <T>(data: unknown) => Promise<T>

interface PrepareEditRequest {
  op: 'prepareEdit'
  sessionId: string
  expectedUserTurnId: string
}

export interface PreservedAttachmentSummary {
  kind: 'image' | 'file'
  name: string | null
}

export interface PreservedTurnSummary {
  attachments: PreservedAttachmentSummary[]
  quoteCount: number
}

export interface EditAndResendRequest {
  op: 'editAndResend'
  sessionId: string
  expectedUserTurnId: string
  replacementUserTurnId: string
  prompt: string
  expectedVersion?: number
  expectedFingerprint?: string
}

export interface CheckEditRequest {
  op: 'checkEdit'
  sessionId: string
  expectedUserTurnId: string
  replacementUserTurnId: string
  expectedPrompt: string
  expectedFingerprint?: string
}

export type RewriteRequest = PrepareEditRequest | EditAndResendRequest | CheckEditRequest

export interface EditAndResendResult {
  op: 'editAndResend'
  sessionId: string
  replacementUserTurnId: string
  accepted: true
  deduplicated: boolean
}

export interface CheckEditResult {
  op: 'checkEdit'
  sessionId: string
  replacementUserTurnId: string
  present: boolean
  matchesPrompt: boolean | null
}

export type RewriteValidationError = 'empty' | 'too_large' | 'nul' | 'unchanged' | 'invalid_id'

export type RewriteErrorCode =
  | 'unauthorized'
  | 'unconfirmed'
  | 'invalidRequest'
  | 'unsupported'
  | 'budgetTooSmall'
  | 'busy'
  | 'stale'
  | 'closed'
  | 'gap'
  | 'unknown'

export interface PendingEditState {
  expectedUserTurnId: string
  replacementUserTurnId: string | null
  originalPrompt: string
  prompt: string
  expectedVersion?: number
  expectedFingerprint?: string
  preserved?: PreservedTurnSummary
  phase: 'editing' | 'sending' | 'unknown' | 'error'
  checking?: boolean
  error?: string
}

export interface EditableRowLike {
  id: string
  body: string
  detail?: {
    kind: string
    role?: string
    turnId?: string | null
    truncated?: boolean
  } | null
}

export interface EditableUserRow {
  rowId: string
  expectedUserTurnId: string
  body: string
}

export interface EditableScanOptions {
  connected: boolean
  archived: boolean
  isDetached: boolean
  hasNewer: boolean
}

const KNOWN_ERROR_CODES = new Set<RewriteErrorCode>([
  'unauthorized',
  'unconfirmed',
  'invalidRequest',
  'unsupported',
  'budgetTooSmall',
  'busy',
  'stale',
  'closed',
  'gap'
])

const encoder = new TextEncoder()

export function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true
    }
  }
  return false
}

export function validRewriteId(raw: string, maxBytes: number): boolean {
  return raw.length > 0 && utf8Bytes(raw) <= maxBytes && raw.trim() === raw && !hasControlChar(raw)
}

export function validRewriteFingerprint(raw: string): boolean {
  return /^[0-9a-f]{64}$/.test(raw)
}

function parsePreservedSummary(raw: unknown): PreservedTurnSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.attachments) || obj.attachments.length > 16) return null
  if (
    typeof obj.quoteCount !== 'number' ||
    !Number.isInteger(obj.quoteCount) ||
    obj.quoteCount < 0 ||
    obj.quoteCount > 8
  ) {
    return null
  }
  const attachments: PreservedAttachmentSummary[] = []
  for (const item of obj.attachments) {
    if (!item || typeof item !== 'object') return null
    const entry = item as Record<string, unknown>
    if (entry.kind !== 'image' && entry.kind !== 'file') return null
    if (
      entry.name !== null &&
      (typeof entry.name !== 'string' ||
        !entry.name.trim() ||
        utf8Bytes(entry.name) > 120 ||
        hasControlChar(entry.name) ||
        /[\\/:]/.test(entry.name))
    )
      return null
    attachments.push({ kind: entry.kind, name: entry.name })
  }
  return { attachments, quoteCount: obj.quoteCount }
}

export function validateRewritePrompt(raw: string): 'empty' | 'too_large' | 'nul' | null {
  if (utf8Bytes(raw) > MAX_REWRITE_PROMPT_BYTES) return 'too_large'
  if (raw.includes('\0')) return 'nul'
  if (raw.trim().length === 0) return 'empty'
  return null
}

export function validateRewriteSubmit(
  prompt: string,
  originalPrompt: string
): RewriteValidationError | null {
  const err = validateRewritePrompt(prompt)
  if (err) return err
  if (prompt.trim() === originalPrompt.trim()) return 'unchanged'
  return null
}

/**
 * Return the single last visible user row eligible for inline edit and resend.
 * Backend `rewrite.rs` remains the authoritative gate for attachments, quotes, spans,
 * steer, and pending/unknown delivery state.
 */
export function findLastEditableUserRow(
  messages: readonly EditableRowLike[],
  opts: EditableScanOptions
): EditableUserRow | null {
  if (!opts.connected || opts.archived || opts.isDetached || opts.hasNewer) {
    return null
  }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const row = messages[i]
    if (!row) continue
    const detail = row.detail
    if (!detail || detail.kind === 'unavailable') {
      return null
    }
    if (detail.kind !== 'message') {
      continue
    }
    if (detail.role !== 'user') {
      continue
    }
    if (detail.truncated) {
      return null
    }
    if (row.body.trim().length === 0) {
      return null
    }
    const expectedUserTurnId = detail.turnId?.trim() || row.id
    if (!validRewriteId(expectedUserTurnId, MAX_REWRITE_ID_BYTES)) {
      return null
    }
    return {
      rowId: row.id,
      expectedUserTurnId,
      body: row.body
    }
  }
  return null
}

export function parseRewriteErrorCode(err: unknown): RewriteErrorCode {
  const raw = err instanceof Error ? err.message.trim() : typeof err === 'string' ? err.trim() : ''
  if (KNOWN_ERROR_CODES.has(raw as RewriteErrorCode)) {
    return raw as RewriteErrorCode
  }
  return 'unknown'
}

export function shouldDemoteRewriteToUnknown(code: RewriteErrorCode): boolean {
  return code === 'unconfirmed' || code === 'closed' || code === 'unknown'
}

export function formatRewriteValidationError(err: RewriteValidationError, zh: boolean): string {
  if (err === 'empty') return zh ? '编辑内容不能为空。' : 'Edited message cannot be empty.'
  if (err === 'too_large') {
    return zh ? '编辑内容不能超过 32 KiB。' : 'Edited message must be at most 32 KiB.'
  }
  if (err === 'nul') {
    return zh ? '编辑内容包含无效空字符。' : 'Edited message contains an invalid NUL character.'
  }
  if (err === 'unchanged') {
    return zh ? '内容未修改，无需重新发送。' : 'No changes to resend.'
  }
  return zh ? '无效的会话或消息标识。' : 'Invalid session or message identifier.'
}

export function formatRewriteError(code: RewriteErrorCode, zh: boolean): string {
  switch (code) {
    case 'stale':
      return zh
        ? '该消息已过期或不再是最后一条可编辑输入，已保留你的编辑内容。'
        : 'This message is stale or no longer the last editable input. Your edit is preserved.'
    case 'unsupported':
      return zh
        ? '仅支持内置 Codex 或 Claude 会话中最后一条普通纯文字消息。'
        : 'Only the last plain text message in a built-in Codex or Claude session can be edited.'
    case 'invalidRequest':
      return zh
        ? '当前消息或会话状态不允许编辑重发，已保留你的编辑内容。'
        : 'This message or session cannot be edited and resent right now. Your edit is preserved.'
    case 'busy':
      return zh
        ? '会话忙碌，请稍后再试。'
        : 'The session is busy. Try again shortly; your edit is preserved.'
    case 'unauthorized':
      return zh
        ? '当前窗口无权编辑重发此消息，已保留你的编辑内容。'
        : 'This window is not authorized to edit and resend this message. Your edit is preserved.'
    case 'budgetTooSmall':
      return zh
        ? '响应超出当前预算限制，已保留你的编辑内容。'
        : 'The response exceeded the budget limit. Your edit is preserved.'
    case 'gap':
      return zh
        ? '历史已更新，请确认最新状态后再试。'
        : 'History changed. Check the latest state before trying again.'
    case 'unconfirmed':
    case 'closed':
    case 'unknown':
      return zh ? '尚未确认重发结果，请查询状态。' : 'The resend is unconfirmed. Check its status.'
  }
}

function validSourceVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff
}

export function rewriteApi(call: RewriteCall) {
  return {
    async prepareEdit(sessionId: string, expectedUserTurnId: string) {
      if (
        !validRewriteId(sessionId, MAX_REWRITE_SESSION_ID_BYTES) ||
        !validRewriteId(expectedUserTurnId, MAX_REWRITE_ID_BYTES)
      ) {
        throw new Error('invalidRequest')
      }
      const payload: PrepareEditRequest = { op: 'prepareEdit', sessionId, expectedUserTurnId }
      const raw = await call<unknown>(payload)
      if (!raw || typeof raw !== 'object') throw new Error('unconfirmed')
      const result = raw as Record<string, unknown>
      if (
        result.op !== 'prepareEdit' ||
        result.sessionId !== sessionId ||
        result.expectedUserTurnId !== expectedUserTurnId ||
        typeof result.replacementUserTurnId !== 'string' ||
        !validRewriteId(result.replacementUserTurnId, MAX_REWRITE_ID_BYTES) ||
        result.replacementUserTurnId === expectedUserTurnId ||
        (result.sourceVersion !== undefined && !validSourceVersion(result.sourceVersion)) ||
        typeof result.prompt !== 'string' ||
        (result.prompt !== '' && validateRewritePrompt(result.prompt) !== null)
      ) {
        throw new Error('unconfirmed')
      }
      if (result.fingerprint !== undefined) {
        if (
          typeof result.fingerprint !== 'string' ||
          !validRewriteFingerprint(result.fingerprint)
        ) {
          throw new Error('unconfirmed')
        }
      }
      let preserved: PreservedTurnSummary | undefined
      if (result.preserved !== undefined) {
        const parsed = parsePreservedSummary(result.preserved)
        if (!parsed) throw new Error('unconfirmed')
        if (
          (parsed.attachments.length > 0 || parsed.quoteCount > 0) &&
          (!result.fingerprint || result.sourceVersion === undefined)
        ) {
          throw new Error('unconfirmed')
        }
        preserved = parsed
      }
      // The editable prose may be empty when the original contains only
      // retained media or quote cards. A replacement still needs new text.
      if (result.prompt === '' && !preserved?.attachments.length && !preserved?.quoteCount) {
        throw new Error('unconfirmed')
      }
      return {
        replacementUserTurnId: result.replacementUserTurnId,
        prompt: result.prompt,
        ...(typeof result.sourceVersion === 'number'
          ? { sourceVersion: result.sourceVersion }
          : {}),
        ...(typeof result.fingerprint === 'string' ? { fingerprint: result.fingerprint } : {}),
        ...(preserved ? { preserved } : {})
      }
    },

    async editAndResend(input: Omit<EditAndResendRequest, 'op'>): Promise<EditAndResendResult> {
      if (
        (input.expectedVersion !== undefined && !validSourceVersion(input.expectedVersion)) ||
        !validRewriteId(input.sessionId, MAX_REWRITE_SESSION_ID_BYTES) ||
        !validRewriteId(input.expectedUserTurnId, MAX_REWRITE_ID_BYTES) ||
        !validRewriteId(input.replacementUserTurnId, MAX_REWRITE_ID_BYTES) ||
        input.expectedUserTurnId === input.replacementUserTurnId ||
        (input.expectedFingerprint !== undefined &&
          !validRewriteFingerprint(input.expectedFingerprint))
      ) {
        throw new Error('invalidRequest')
      }
      if (validateRewritePrompt(input.prompt) !== null) {
        throw new Error('invalidRequest')
      }
      const payload: EditAndResendRequest = {
        op: 'editAndResend',
        sessionId: input.sessionId,
        expectedUserTurnId: input.expectedUserTurnId,
        replacementUserTurnId: input.replacementUserTurnId,
        prompt: input.prompt,
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        ...(input.expectedFingerprint !== undefined
          ? { expectedFingerprint: input.expectedFingerprint }
          : {})
      }
      const res = await call<unknown>(payload)
      if (
        !res ||
        typeof res !== 'object' ||
        (res as Record<string, unknown>).op !== 'editAndResend' ||
        (res as Record<string, unknown>).sessionId !== input.sessionId ||
        (res as Record<string, unknown>).replacementUserTurnId !== input.replacementUserTurnId ||
        (res as Record<string, unknown>).accepted !== true ||
        typeof (res as Record<string, unknown>).deduplicated !== 'boolean'
      ) {
        throw new Error('unconfirmed')
      }
      return res as EditAndResendResult
    },

    async checkEdit(input: {
      sessionId: string
      expectedUserTurnId: string
      replacementUserTurnId: string
      expectedPrompt: string
      expectedFingerprint?: string
    }): Promise<CheckEditResult> {
      if (
        !validRewriteId(input.sessionId, MAX_REWRITE_SESSION_ID_BYTES) ||
        !validRewriteId(input.expectedUserTurnId, MAX_REWRITE_ID_BYTES) ||
        !validRewriteId(input.replacementUserTurnId, MAX_REWRITE_ID_BYTES) ||
        input.expectedUserTurnId === input.replacementUserTurnId ||
        (input.expectedFingerprint !== undefined &&
          !validRewriteFingerprint(input.expectedFingerprint))
      ) {
        throw new Error('invalidRequest')
      }
      if (validateRewritePrompt(input.expectedPrompt) !== null) {
        throw new Error('invalidRequest')
      }
      const payload: CheckEditRequest = {
        op: 'checkEdit',
        sessionId: input.sessionId,
        expectedUserTurnId: input.expectedUserTurnId,
        replacementUserTurnId: input.replacementUserTurnId,
        expectedPrompt: input.expectedPrompt,
        ...(input.expectedFingerprint !== undefined
          ? { expectedFingerprint: input.expectedFingerprint }
          : {})
      }
      const res = await call<unknown>(payload)
      if (
        !res ||
        typeof res !== 'object' ||
        (res as Record<string, unknown>).op !== 'checkEdit' ||
        (res as Record<string, unknown>).sessionId !== input.sessionId ||
        (res as Record<string, unknown>).replacementUserTurnId !== input.replacementUserTurnId ||
        typeof (res as Record<string, unknown>).present !== 'boolean' ||
        ((res as Record<string, unknown>).present
          ? typeof (res as Record<string, unknown>).matchesPrompt !== 'boolean'
          : (res as Record<string, unknown>).matchesPrompt !== null)
      ) {
        throw new Error('unconfirmed')
      }
      return res as CheckEditResult
    }
  }
}
