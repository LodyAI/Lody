/**
 * Pure, dependency-free Desktop Next adapter for the `nextCloud` device-pairing
 * commands. Never fetches, accepts, displays, logs, or retains pairing codes,
 * QR payloads, tokens, keys, or host secrets.
 */

export const CLOUD_PAIR_CHECK_TIMEOUT_MS = 12_000
export const CLOUD_PAIR_CANCEL_TIMEOUT_MS = 12_000
export const CLOUD_PAIR_INTERACTIVE_TIMEOUT_MS = 180_000

export type CloudPairingState =
  | 'waiting'
  | 'joined'
  | 'approved'
  | 'declined'
  | 'withdrawn'
  | 'expired'
  | 'cancelled'
  | 'unknown'

const PAIRING_STATES = new Set<CloudPairingState>([
  'waiting',
  'joined',
  'approved',
  'declined',
  'withdrawn',
  'expired',
  'cancelled',
  'unknown'
])

const TERMINAL_STATES = new Set<CloudPairingState>([
  'joined',
  'approved',
  'declined',
  'withdrawn',
  'expired',
  'cancelled'
])

export type CloudPairingErrorCode =
  | 'timeout'
  | 'unauthorized'
  | 'unconfirmed'
  | 'busy'
  | 'stale'
  | 'closed'
  | 'unsupported'
  | 'invalidRequest'
  | 'unknown'

const KNOWN_ERROR_CODES = new Set<CloudPairingErrorCode>([
  'timeout',
  'unauthorized',
  'unconfirmed',
  'busy',
  'stale',
  'closed',
  'unsupported',
  'invalidRequest'
])

export type CloudPairingRequest =
  | { op: 'pairStart'; workspaceId: string }
  | { op: 'pairCheck'; workspaceId: string; attemptId: string }
  | { op: 'pairCancel'; workspaceId: string; attemptId: string }
  | { op: 'pairInspect'; workspaceId: string; scopeId: string }

export type CloudPairingResult = {
  workspaceId: string
  attemptId: string
  state: CloudPairingState
  /** Unix timestamp in milliseconds. */
  expiresAt: number
}

export type CloudPairingCall = (data: unknown) => Promise<unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

export function buildPairStartRequest(
  workspaceId: string
): Extract<CloudPairingRequest, { op: 'pairStart' }> {
  if (!isNonEmptyId(workspaceId)) {
    throw new Error('invalidRequest')
  }
  return { op: 'pairStart', workspaceId }
}

export function buildPairCheckRequest(
  workspaceId: string,
  attemptId: string
): Extract<CloudPairingRequest, { op: 'pairCheck' }> {
  if (!isNonEmptyId(workspaceId) || !isNonEmptyId(attemptId)) {
    throw new Error('invalidRequest')
  }
  return { op: 'pairCheck', workspaceId, attemptId }
}

export function buildPairCancelRequest(
  workspaceId: string,
  attemptId: string
): Extract<CloudPairingRequest, { op: 'pairCancel' }> {
  if (!isNonEmptyId(workspaceId) || !isNonEmptyId(attemptId)) {
    throw new Error('invalidRequest')
  }
  return { op: 'pairCancel', workspaceId, attemptId }
}

export function buildPairInspectRequest(
  workspaceId: string,
  scopeId: string
): Extract<CloudPairingRequest, { op: 'pairInspect' }> {
  if (!isNonEmptyId(workspaceId) || !isNonEmptyId(scopeId)) {
    throw new Error('invalidRequest')
  }
  return { op: 'pairInspect', workspaceId, scopeId }
}

/**
 * Strictly projects a pairing response to `{ workspaceId, attemptId, state, expiresAt }`.
 * Drops any unexpected properties and rejects mismatched workspace or attempt IDs.
 */
export function parseCloudPairingResult(
  raw: unknown,
  expectedWorkspaceId: string,
  expectedAttemptId?: string
): CloudPairingResult | null {
  if (!isRecord(raw) || !isNonEmptyId(expectedWorkspaceId)) return null
  const { workspaceId, attemptId, state, expiresAt } = raw
  if (!isNonEmptyId(workspaceId) || workspaceId !== expectedWorkspaceId) return null
  if (!isNonEmptyId(attemptId)) return null
  if (expectedAttemptId !== undefined && attemptId !== expectedAttemptId) return null
  if (typeof state !== 'string' || !PAIRING_STATES.has(state as CloudPairingState)) return null
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    return null
  }
  return {
    workspaceId,
    attemptId,
    state: state as CloudPairingState,
    expiresAt
  }
}

export function isTerminalPairingState(state: CloudPairingState): boolean {
  return TERMINAL_STATES.has(state)
}

export function canCheckOrCancelPairing(result: CloudPairingResult | null): boolean {
  return result !== null && (result.state === 'waiting' || result.state === 'unknown')
}

export function classifyPairingError(error: unknown): CloudPairingErrorCode {
  if (isRecord(error) && typeof error.code === 'string') {
    const code = error.code as CloudPairingErrorCode
    if (KNOWN_ERROR_CODES.has(code)) return code
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  if (KNOWN_ERROR_CODES.has(message as CloudPairingErrorCode)) {
    return message as CloudPairingErrorCode
  }
  return 'unknown'
}

export async function callWithTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('invalidRequest')
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function runPairingCall(
  call: CloudPairingCall,
  request: CloudPairingRequest,
  timeoutMs: number,
  expectedAttemptId?: string
): Promise<CloudPairingResult> {
  const raw = await callWithTimeout(
    Promise.resolve().then(() => call(request)),
    timeoutMs
  )
  const parsed = parseCloudPairingResult(raw, request.workspaceId, expectedAttemptId)
  if (!parsed) throw new Error('unconfirmed')
  return parsed
}

export function startCloudPairing(
  call: CloudPairingCall,
  workspaceId: string
): Promise<CloudPairingResult> {
  const request = buildPairStartRequest(workspaceId)
  return runPairingCall(call, request, CLOUD_PAIR_INTERACTIVE_TIMEOUT_MS)
}

export function checkCloudPairing(
  call: CloudPairingCall,
  workspaceId: string,
  attemptId: string
): Promise<CloudPairingResult> {
  const request = buildPairCheckRequest(workspaceId, attemptId)
  return runPairingCall(call, request, CLOUD_PAIR_CHECK_TIMEOUT_MS, request.attemptId)
}

export function cancelCloudPairing(
  call: CloudPairingCall,
  workspaceId: string,
  attemptId: string
): Promise<CloudPairingResult> {
  const request = buildPairCancelRequest(workspaceId, attemptId)
  return runPairingCall(call, request, CLOUD_PAIR_CANCEL_TIMEOUT_MS, request.attemptId)
}

export function inspectCloudPairing(
  call: CloudPairingCall,
  workspaceId: string,
  scopeId: string
): Promise<CloudPairingResult> {
  const request = buildPairInspectRequest(workspaceId, scopeId)
  return runPairingCall(call, request, CLOUD_PAIR_INTERACTIVE_TIMEOUT_MS)
}
