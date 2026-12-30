/**
 * Pure, dependency-free Desktop Next T2+ cloud plain-text session creation
 * contract layered on `desktopWorkspace/nextCloud`.
 * Never persists drafts or tickets to disk, and never sends account, machine,
 * deployment, path, credential, or agent config fields.
 */
import {
  CLOUD_SEND_MAX_BYTES,
  validateCloudSendText,
  type CloudInputReceiptState,
  type CloudSendTextCheck
} from './cloud-send-api'

export {
  CLOUD_SEND_MAX_BYTES,
  validateCloudSendText,
  type CloudInputReceiptState,
  type CloudSendTextCheck
}

export const CLOUD_CREATE_DEFAULT_LIMIT = 20
export const CLOUD_CREATE_MAX_LIMIT = 20

export type CloudCreateScope = {
  workspaceId: string
  scopeId: string
}

export type CloudCreateRequest =
  | ({ op: 'createOptions'; after?: string; limit?: number } & CloudCreateScope)
  | ({
      op: 'createSubmit'
      sessionId: string
      inputId: string
      optionId: string
      text: string
    } & CloudCreateScope)
  | ({ op: 'createReceipt'; sessionId: string; inputId: string } & CloudCreateScope)

export type CloudCreateCall = <T>(payload: CloudCreateRequest) => Promise<T>

export type CloudCreateOption = {
  optionId: string
  machineName: string
  agentName: string
  projectName: string
}

export type CloudCreateOptionsPage = {
  sessionId: string
  inputId: string
  items: CloudCreateOption[]
  next: string | null
}

export type CloudCreateReceipt = {
  sessionId: string
  inputId: string
  state: CloudInputReceiptState
}

export type CloudCreateTicket = {
  workspaceId: string
  sessionId: string
  inputId: string
}

export type CloudPendingCreate = CloudCreateTicket & {
  optionId: string
  text: string
  state: 'submitting' | 'unknown' | 'conflict'
}

const MAX_LABEL_BYTES = 160
const utf8Encoder = new TextEncoder()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function sanitizeLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const collapsed = raw.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  if (!collapsed) return null
  let out = ''
  let bytes = 0
  for (const ch of collapsed) {
    const chBytes = utf8Encoder.encode(ch).byteLength
    if (bytes + chBytes > MAX_LABEL_BYTES) break
    out += ch
    bytes += chBytes
  }
  const trimmed = out.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function buildCloudCreateOptionsRequest(
  scope: CloudCreateScope,
  opts: { after?: string; limit?: number } = {}
): Extract<CloudCreateRequest, { op: 'createOptions' }> {
  if (!isNonEmptyString(scope.workspaceId) || !isNonEmptyString(scope.scopeId)) {
    throw new Error('invalidRequest')
  }
  const limit = opts.limit ?? CLOUD_CREATE_DEFAULT_LIMIT
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CLOUD_CREATE_MAX_LIMIT) {
    throw new Error('invalidRequest')
  }
  if (opts.after !== undefined && !isNonEmptyString(opts.after)) {
    throw new Error('invalidRequest')
  }
  return {
    op: 'createOptions',
    workspaceId: scope.workspaceId,
    scopeId: scope.scopeId,
    limit,
    ...(opts.after !== undefined ? { after: opts.after } : {})
  }
}

export function buildCloudCreateSubmitRequest(
  scope: CloudCreateScope,
  params: { sessionId: string; inputId: string; optionId: string; text: string }
): Extract<CloudCreateRequest, { op: 'createSubmit' }> {
  if (
    !isNonEmptyString(scope.workspaceId) ||
    !isNonEmptyString(scope.scopeId) ||
    !isNonEmptyString(params.sessionId) ||
    !isNonEmptyString(params.inputId) ||
    !isNonEmptyString(params.optionId)
  ) {
    throw new Error('invalidRequest')
  }
  const check = validateCloudSendText(params.text)
  if (!check.ok) {
    throw new Error(check.reason === 'tooLarge' ? 'tooLarge' : 'invalidRequest')
  }
  return {
    op: 'createSubmit',
    workspaceId: scope.workspaceId,
    scopeId: scope.scopeId,
    sessionId: params.sessionId,
    inputId: params.inputId,
    optionId: params.optionId,
    text: params.text
  }
}

export function buildCloudCreateReceiptRequest(
  scope: CloudCreateScope,
  ticket: { sessionId: string; inputId: string }
): Extract<CloudCreateRequest, { op: 'createReceipt' }> {
  if (
    !isNonEmptyString(scope.workspaceId) ||
    !isNonEmptyString(scope.scopeId) ||
    !isNonEmptyString(ticket.sessionId) ||
    !isNonEmptyString(ticket.inputId)
  ) {
    throw new Error('invalidRequest')
  }
  return {
    op: 'createReceipt',
    workspaceId: scope.workspaceId,
    scopeId: scope.scopeId,
    sessionId: ticket.sessionId,
    inputId: ticket.inputId
  }
}

/**
 * Validates `createOptions` with a strict allowlist (opaque `optionId` plus
 * display names only; never forwards machine/project/agent IDs or paths).
 */
export function parseCloudCreateOptions(raw: unknown): CloudCreateOptionsPage | null {
  if (!isRecord(raw)) return null
  if (!isNonEmptyString(raw.sessionId) || !isNonEmptyString(raw.inputId)) return null
  if (!Array.isArray(raw.items)) return null
  const next = raw.next === null ? null : isNonEmptyString(raw.next) ? raw.next : undefined
  if (next === undefined) return null

  const seen = new Set<string>()
  const items: CloudCreateOption[] = []
  for (const entry of raw.items.slice(0, CLOUD_CREATE_MAX_LIMIT)) {
    if (!isRecord(entry) || !isNonEmptyString(entry.optionId)) return null
    if (seen.has(entry.optionId)) continue
    const machineName = sanitizeLabel(entry.machineName)
    const agentName = sanitizeLabel(entry.agentName)
    const projectName = sanitizeLabel(entry.projectName)
    if (!machineName || !agentName || !projectName) return null
    seen.add(entry.optionId)
    items.push({
      optionId: entry.optionId,
      machineName,
      agentName,
      projectName
    })
  }
  return {
    sessionId: raw.sessionId,
    inputId: raw.inputId,
    items,
    next
  }
}

/**
 * Validates `createSubmit` / `createReceipt` replies strictly against the
 * original reserved `(sessionId, inputId)`. Mismatches fail closed to `null`.
 */
export function parseCloudCreateReceipt(
  raw: unknown,
  expected: { sessionId: string; inputId: string }
): CloudCreateReceipt | null {
  if (!isRecord(raw)) return null
  if (raw.sessionId !== expected.sessionId || raw.inputId !== expected.inputId) return null
  if (raw.state !== 'accepted' && raw.state !== 'unknown' && raw.state !== 'conflict') return null
  return {
    sessionId: raw.sessionId,
    inputId: raw.inputId,
    state: raw.state
  }
}

/**
 * Cross-scope receipt checks are allowed only within the same verified
 * workspace, account, and deployment.
 */
export function canCheckCloudCreateReceipt(
  pending: CloudPendingCreate | null,
  workspaceId: string,
  sameAccountAndDeployment: boolean
): boolean {
  if (!pending || !sameAccountAndDeployment) return false
  return pending.workspaceId === workspaceId
}

/**
 * Avoid allocating a fresh server creation ticket while an existing ticket is
 * still pending receipt verification or conflict review.
 */
export function shouldLoadCloudCreateOptions(params: {
  writable: boolean
  hasPending: boolean
}): boolean {
  return params.writable && !params.hasPending
}

export function demoteSubmittingCloudCreate(
  pending: CloudPendingCreate | null
): CloudPendingCreate | null {
  if (!pending || pending.state !== 'submitting') return pending
  return { ...pending, state: 'unknown' }
}

export function applyCreateTicketOutcome(
  currentPending: CloudPendingCreate | null,
  ticket: CloudCreateTicket,
  outcome: CloudInputReceiptState
): {
  matched: boolean
  nextPending: CloudPendingCreate | null
  clearDraftIfEqual: string | null
} {
  if (
    !currentPending ||
    currentPending.workspaceId !== ticket.workspaceId ||
    currentPending.sessionId !== ticket.sessionId ||
    currentPending.inputId !== ticket.inputId
  ) {
    return { matched: false, nextPending: currentPending, clearDraftIfEqual: null }
  }
  if (outcome === 'accepted') {
    return { matched: true, nextPending: null, clearDraftIfEqual: currentPending.text }
  }
  return {
    matched: true,
    nextPending: { ...currentPending, state: outcome === 'conflict' ? 'conflict' : 'unknown' },
    clearDraftIfEqual: null
  }
}

export function cloudCreateApi(call: CloudCreateCall) {
  return {
    async createOptions(
      scope: CloudCreateScope,
      opts: { after?: string; limit?: number } = {}
    ): Promise<CloudCreateOptionsPage> {
      const parsed = parseCloudCreateOptions(
        await call<unknown>(buildCloudCreateOptionsRequest(scope, opts))
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },

    async createSubmit(
      scope: CloudCreateScope,
      params: { sessionId: string; inputId: string; optionId: string; text: string }
    ): Promise<CloudCreateReceipt> {
      const parsed = parseCloudCreateReceipt(
        await call<unknown>(buildCloudCreateSubmitRequest(scope, params)),
        params
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    },

    async createReceipt(
      scope: CloudCreateScope,
      ticket: { sessionId: string; inputId: string }
    ): Promise<CloudCreateReceipt> {
      const parsed = parseCloudCreateReceipt(
        await call<unknown>(buildCloudCreateReceiptRequest(scope, ticket)),
        ticket
      )
      if (!parsed) throw new Error('unconfirmed')
      return parsed
    }
  }
}
