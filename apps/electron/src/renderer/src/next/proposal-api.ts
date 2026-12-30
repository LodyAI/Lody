export const PROPOSALS_ACTION = 'nextProposals'
export const PROPOSAL_SESSION_ID_MAX_BYTES = 128
export const PROPOSAL_TURN_ID_MAX_BYTES = 256
export const PROPOSAL_ITEM_ID_MAX_BYTES = 128
export const PROPOSAL_OUTCOME_MAX_BYTES = 64
export const PROPOSAL_TITLE_MAX_BYTES = 256
export const PROPOSAL_TRIGGER_KIND_MAX_BYTES = 64
export const PROPOSAL_PLAN_MARKDOWN_MAX_BYTES = 16 * 1024
export const PROPOSAL_CURSOR_MAX_BYTES = 64
export const PROPOSAL_MAX_ITEMS = 64

export type ProposalsCall = <T>(data: unknown) => Promise<T>

export type ProposalPlanStatus = 'delta' | 'completed' | 'cleared'

export type ProposalNoticeKind =
  | 'agent_role_proposal'
  | 'schedule_proposal'
  | 'schedule_edit_proposal'

export type ProposalErrorCode =
  | 'invalidRequest'
  | 'unauthorized'
  | 'stale'
  | 'unsupported'
  | 'closed'
  | 'busy'
  | 'unconfirmed'
  | 'budgetTooSmall'
  | 'invalidResponse'
  | 'unknown'

export interface ProposalPlan {
  turnId: string
  status: ProposalPlanStatus
  isLatest: boolean
  markdown: string
  truncated: boolean
}

export interface ProposalPatchSummary {
  hasTitle: boolean
  hasPrompt: boolean
  hasRule: boolean
  title: string | null
}

export interface ProposalNotice {
  itemId: string
  kind: ProposalNoticeKind
  proposalId: string | null
  scheduleId: string | null
  baseActivityId: string | null
  outcome: string | null
  requesterMatchesCaller: boolean | null
  title: string | null
  triggerKind: string | null
  patchSummary: ProposalPatchSummary | null
  fingerprint: string
  decideSupported: boolean
}

export interface ProposalInspectRequest {
  op: 'inspect'
  sessionId: string
  turnId: string
  cursor?: string
}

export interface ProposalInspectResult {
  op: 'inspect'
  sessionId: string
  turnId: string
  version: number | null
  decideSupported: boolean
  decideBlockedReason: string | null
  plans: ProposalPlan[]
  proposals: ProposalNotice[]
  plansTruncated: boolean
  proposalsTruncated: boolean
  nextCursor: string | null
  skippedMalformed: number
}

export type ProposalsApi = ReturnType<typeof proposalsApi>

const textEncoder = new TextEncoder()
const FINGERPRINT_RE = /^[0-9a-f]{64}$/i
const PLAN_STATUSES = new Set<ProposalPlanStatus>(['delta', 'completed', 'cleared'])
const NOTICE_KINDS = new Set<ProposalNoticeKind>([
  'agent_role_proposal',
  'schedule_proposal',
  'schedule_edit_proposal'
])

function byteLength(raw: string): number {
  return textEncoder.encode(raw).byteLength
}

function hasControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isValidId(raw: unknown, maxBytes: number): raw is string {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw === raw.trim() &&
    byteLength(raw) <= maxBytes &&
    !hasControlChars(raw)
  )
}

export function isValidProposalSessionId(raw: unknown): raw is string {
  return isValidId(raw, PROPOSAL_SESSION_ID_MAX_BYTES)
}

export function isValidProposalTurnId(raw: unknown): raw is string {
  return isValidId(raw, PROPOSAL_TURN_ID_MAX_BYTES)
}

/**
 * The request addresses the primary message displayed on this row.
 */
export function canInspectProposalTurn(sessionId: unknown, turnId: unknown): boolean {
  return isValidProposalSessionId(sessionId) && isValidProposalTurnId(turnId)
}

function readNullableBoundedString(
  record: Record<string, unknown>,
  key: string,
  maxBytes: number
): string | null {
  const value = record[key]
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' || byteLength(value) > maxBytes) {
    throw new Error('invalidResponse')
  }
  return value
}

function parsePlan(raw: unknown): ProposalPlan {
  if (!isRecord(raw)) throw new Error('invalidResponse')
  if (!isValidProposalTurnId(raw.turnId)) throw new Error('invalidResponse')
  if (typeof raw.status !== 'string' || !PLAN_STATUSES.has(raw.status as ProposalPlanStatus)) {
    throw new Error('invalidResponse')
  }
  if (typeof raw.isLatest !== 'boolean' || typeof raw.truncated !== 'boolean') {
    throw new Error('invalidResponse')
  }
  if (
    typeof raw.markdown !== 'string' ||
    byteLength(raw.markdown) > PROPOSAL_PLAN_MARKDOWN_MAX_BYTES
  ) {
    throw new Error('invalidResponse')
  }
  return {
    turnId: raw.turnId,
    status: raw.status as ProposalPlanStatus,
    isLatest: raw.isLatest,
    markdown: raw.markdown,
    truncated: raw.truncated
  }
}

function parsePatchSummary(raw: unknown): ProposalPatchSummary | null {
  if (raw === null || raw === undefined) return null
  if (!isRecord(raw)) throw new Error('invalidResponse')
  if (
    typeof raw.hasTitle !== 'boolean' ||
    typeof raw.hasPrompt !== 'boolean' ||
    typeof raw.hasRule !== 'boolean'
  ) {
    throw new Error('invalidResponse')
  }
  return {
    hasTitle: raw.hasTitle,
    hasPrompt: raw.hasPrompt,
    hasRule: raw.hasRule,
    title: readNullableBoundedString(raw, 'title', PROPOSAL_TITLE_MAX_BYTES)
  }
}

function parseProposal(raw: unknown): ProposalNotice {
  if (!isRecord(raw)) throw new Error('invalidResponse')
  if (!isValidId(raw.itemId, PROPOSAL_ITEM_ID_MAX_BYTES)) throw new Error('invalidResponse')
  if (typeof raw.kind !== 'string' || !NOTICE_KINDS.has(raw.kind as ProposalNoticeKind)) {
    throw new Error('invalidResponse')
  }
  if (
    raw.requesterMatchesCaller !== null &&
    raw.requesterMatchesCaller !== undefined &&
    typeof raw.requesterMatchesCaller !== 'boolean'
  ) {
    throw new Error('invalidResponse')
  }
  if (typeof raw.fingerprint !== 'string' || !FINGERPRINT_RE.test(raw.fingerprint)) {
    throw new Error('invalidResponse')
  }
  if (typeof raw.decideSupported !== 'boolean') throw new Error('invalidResponse')
  return {
    itemId: raw.itemId,
    kind: raw.kind as ProposalNoticeKind,
    proposalId: readNullableBoundedString(raw, 'proposalId', PROPOSAL_ITEM_ID_MAX_BYTES),
    scheduleId: readNullableBoundedString(raw, 'scheduleId', PROPOSAL_ITEM_ID_MAX_BYTES),
    baseActivityId: readNullableBoundedString(raw, 'baseActivityId', PROPOSAL_ITEM_ID_MAX_BYTES),
    outcome: readNullableBoundedString(raw, 'outcome', PROPOSAL_OUTCOME_MAX_BYTES),
    requesterMatchesCaller:
      raw.requesterMatchesCaller === undefined ? null : raw.requesterMatchesCaller,
    title: readNullableBoundedString(raw, 'title', PROPOSAL_TITLE_MAX_BYTES),
    triggerKind: readNullableBoundedString(raw, 'triggerKind', PROPOSAL_TRIGGER_KIND_MAX_BYTES),
    patchSummary: parsePatchSummary(raw.patchSummary),
    fingerprint: raw.fingerprint.toLowerCase(),
    decideSupported: raw.decideSupported
  }
}

export function parseProposalInspectResult(
  raw: unknown,
  expectedSessionId: string,
  expectedTurnId: string
): ProposalInspectResult {
  if (!isRecord(raw)) throw new Error('invalidResponse')
  if (raw.op !== 'inspect') throw new Error('invalidResponse')
  if (raw.sessionId !== expectedSessionId || raw.turnId !== expectedTurnId) {
    throw new Error('stale')
  }
  if (
    raw.version !== null &&
    (typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 0)
  ) {
    throw new Error('invalidResponse')
  }
  if (
    typeof raw.decideSupported !== 'boolean' ||
    typeof raw.plansTruncated !== 'boolean' ||
    typeof raw.proposalsTruncated !== 'boolean'
  ) {
    throw new Error('invalidResponse')
  }
  if (
    !Array.isArray(raw.plans) ||
    !Array.isArray(raw.proposals) ||
    raw.plans.length > PROPOSAL_MAX_ITEMS ||
    raw.proposals.length > PROPOSAL_MAX_ITEMS
  ) {
    throw new Error('invalidResponse')
  }
  const decideBlockedReason = readNullableBoundedString(
    raw,
    'decideBlockedReason',
    PROPOSAL_OUTCOME_MAX_BYTES
  )
  let nextCursor: string | null = null
  if (raw.nextCursor !== null && raw.nextCursor !== undefined) {
    if (!isValidId(raw.nextCursor, PROPOSAL_CURSOR_MAX_BYTES)) {
      throw new Error('invalidResponse')
    }
    nextCursor = raw.nextCursor
  }
  let skippedMalformed = 0
  if (raw.skippedMalformed !== undefined && raw.skippedMalformed !== null) {
    if (
      typeof raw.skippedMalformed !== 'number' ||
      !Number.isSafeInteger(raw.skippedMalformed) ||
      raw.skippedMalformed < 0
    ) {
      throw new Error('invalidResponse')
    }
    skippedMalformed = raw.skippedMalformed
  }
  return {
    op: 'inspect',
    sessionId: expectedSessionId,
    turnId: expectedTurnId,
    version: raw.version,
    decideSupported: raw.decideSupported,
    decideBlockedReason,
    plans: raw.plans.map(parsePlan),
    proposals: raw.proposals.map(parseProposal),
    plansTruncated: raw.plansTruncated,
    proposalsTruncated: raw.proposalsTruncated,
    nextCursor,
    skippedMalformed
  }
}

export function classifyProposalError(reason: unknown): ProposalErrorCode {
  const message =
    reason instanceof Error
      ? reason.message.trim()
      : typeof reason === 'string'
        ? reason.trim()
        : ''
  switch (message) {
    case 'invalidRequest':
    case 'unauthorized':
    case 'stale':
    case 'unsupported':
    case 'closed':
    case 'busy':
    case 'unconfirmed':
    case 'budgetTooSmall':
    case 'invalidResponse':
      return message
    default:
      return 'unknown'
  }
}

/**
 * Read-only wrapper around `client.proposals<T>(data)`.
 * Deliberately omits `op: "decide"` until the daemon exposes guarded proposal
 * decision and cross-reconnect receipt lookup primitives.
 */
export function proposalsApi(call: ProposalsCall) {
  return {
    async inspect(
      sessionId: string,
      turnId: string,
      cursor?: string
    ): Promise<ProposalInspectResult> {
      if (!isValidProposalSessionId(sessionId) || !isValidProposalTurnId(turnId)) {
        throw new Error('invalidRequest')
      }
      if (cursor !== undefined && !isValidId(cursor, PROPOSAL_CURSOR_MAX_BYTES)) {
        throw new Error('invalidRequest')
      }
      const payload: ProposalInspectRequest = {
        op: 'inspect',
        sessionId,
        turnId,
        ...(cursor !== undefined ? { cursor } : {})
      }
      const raw = await call<unknown>(payload)
      return parseProposalInspectResult(raw, sessionId, turnId)
    }
  }
}
