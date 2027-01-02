export const LEGACY_TURN_FALLBACK_PATTERNS: readonly RegExp[] = [
  /^next[A-Z]/,
  /^roost(Read|Observe|Accept|Replace|Count|Lookup|Compare|Apply|Respond|Send|Stop|Cancel)/
]

export const LEGACY_COMMIT_OP = 'desktopWorkspace.commit'

export type MessageSendKind = 'plain' | 'rich'
export type RichMessageReason = 'quote' | 'annotation' | 'mention'

export interface MessageChannelCheckInput {
  daemonLines: readonly string[]
  sessionId?: string
  kind: MessageSendKind
  richReason?: RichMessageReason
  label?: string
}

export interface MessageChannelCheckResult {
  label: string
  kind: MessageSendKind
  richReason?: RichMessageReason
  sessionId?: string
  usedInputSubmit: boolean
  legacyTurnOps: string[]
  commitOps: string[]
  status: 'ok' | 'allowed_legacy_rich' | 'forbidden_legacy_fallback' | 'missing_input_submit'
  reportTag?: string
}

interface RawTraceRecord {
  target?: unknown
  message?: unknown
  method?: unknown
  session_id?: unknown
  fields?: Record<string, unknown>
}

function stripNamespace(op: string): string {
  const trimmed = op.trim()
  const dot = trimmed.indexOf('.')
  return dot >= 0 ? trimmed.slice(dot + 1) : trimmed
}

export function isLegacyTurnFallbackOp(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const stripped = stripNamespace(trimmed)
  return LEGACY_TURN_FALLBACK_PATTERNS.some(
    (pattern) => pattern.test(trimmed) || pattern.test(stripped)
  )
}

export function evaluateMessageSendChannel(
  input: MessageChannelCheckInput
): MessageChannelCheckResult {
  const label = input.label ?? input.sessionId ?? 'message-send'
  let usedInputSubmit = false
  const legacyTurnOps = new Set<string>()
  const commitOps = new Set<string>()

  for (const line of input.daemonLines) {
    if (!line) continue
    let rec: RawTraceRecord
    try {
      rec = JSON.parse(line) as RawTraceRecord
    } catch {
      continue
    }
    const fields =
      rec.fields && typeof rec.fields === 'object' ? rec.fields : ({} as Record<string, unknown>)
    const recSession =
      typeof rec.session_id === 'string'
        ? rec.session_id
        : typeof fields.session_id === 'string'
          ? fields.session_id
          : ''
    if (input.sessionId && recSession && recSession !== input.sessionId) continue

    const isCompleted =
      (rec.message === 'rpc completed' && rec.target === 'lody_app_server::router_dispatch') ||
      (rec.message === 'slow rpc completed' && rec.target === 'lody_app_server::diagnostics')
    const method =
      typeof rec.method === 'string'
        ? rec.method
        : typeof fields.method === 'string'
          ? fields.method
          : ''
    if (isCompleted && method === 'input/submit') {
      usedInputSubmit = true
    }

    for (const candidate of [rec.method, fields.method, fields.op, fields.action]) {
      if (typeof candidate !== 'string') continue
      if (isLegacyTurnFallbackOp(candidate)) {
        legacyTurnOps.add(candidate)
      }
      if (candidate === LEGACY_COMMIT_OP && isCompleted) {
        commitOps.add(candidate)
      }
    }
  }

  const sortedLegacy = Array.from(legacyTurnOps).sort()
  const sortedCommits = Array.from(commitOps).sort()

  // Note: desktopWorkspace.commit is also legitimately used for metadata edits (rename/archive/pin).
  // We treat desktopWorkspace.commit as a turn fallback only when input/submit did not fire.
  const fellBackToLegacy = sortedLegacy.length > 0 || (!usedInputSubmit && sortedCommits.length > 0)

  if (input.kind === 'rich') {
    if (fellBackToLegacy) {
      const ops = sortedLegacy.length > 0 ? sortedLegacy : sortedCommits
      const reason = input.richReason ?? 'mention'
      return {
        label,
        kind: input.kind,
        richReason: reason,
        sessionId: input.sessionId,
        usedInputSubmit,
        legacyTurnOps: sortedLegacy,
        commitOps: sortedCommits,
        status: 'allowed_legacy_rich',
        reportTag: `[LEGACY_CHANNEL_ALLOWED:${reason}] ${label}: ${ops.join(', ')}`
      }
    }
    return {
      label,
      kind: input.kind,
      richReason: input.richReason,
      sessionId: input.sessionId,
      usedInputSubmit,
      legacyTurnOps: sortedLegacy,
      commitOps: sortedCommits,
      status: 'ok'
    }
  }

  if (fellBackToLegacy) {
    const ops = sortedLegacy.length > 0 ? sortedLegacy : sortedCommits
    return {
      label,
      kind: input.kind,
      sessionId: input.sessionId,
      usedInputSubmit,
      legacyTurnOps: sortedLegacy,
      commitOps: sortedCommits,
      status: 'forbidden_legacy_fallback',
      reportTag: `[LEGACY_CHANNEL_FORBIDDEN] ${label}: ${ops.join(', ')} (usedInputSubmit=${usedInputSubmit})`
    }
  }
  if (!usedInputSubmit) {
    return {
      label,
      kind: input.kind,
      sessionId: input.sessionId,
      usedInputSubmit,
      legacyTurnOps: sortedLegacy,
      commitOps: sortedCommits,
      status: 'missing_input_submit',
      reportTag: `[MISSING_INPUT_SUBMIT] ${label}: plain-text send did not record input/submit`
    }
  }
  return {
    label,
    kind: input.kind,
    sessionId: input.sessionId,
    usedInputSubmit,
    legacyTurnOps: sortedLegacy,
    commitOps: sortedCommits,
    status: 'ok'
  }
}

export function assertMessageSendChannel(
  input: MessageChannelCheckInput
): MessageChannelCheckResult {
  const result = evaluateMessageSendChannel(input)
  if (result.status === 'forbidden_legacy_fallback') {
    throw new Error(
      `Plain-text message "${result.label}" fell back to legacy send channel instead of input/submit: ${result.reportTag}`
    )
  }
  if (result.status === 'missing_input_submit') {
    throw new Error(
      `Plain-text message "${result.label}" did not emit input/submit in daemon trace`
    )
  }
  return result
}
