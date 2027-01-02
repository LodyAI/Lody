export const LEGACY_TURN_FALLBACK_PATTERNS: readonly RegExp[] = [
  /^next[A-Z]/,
  /^roost(Read|Observe|Accept|Replace|Count|Lookup|Compare|Apply|Respond|Send|Stop|Cancel)/
]

export const LEGACY_COMMIT_OP = 'desktopWorkspace.commit'

export type MessageSendKind = 'plain' | 'rich'
export type RichMessageReason = 'quote' | 'annotation' | 'mention'
export type SessionFormat = 'roost' | 'loro'

export interface MessageChannelCheckInput {
  daemonLines: readonly string[]
  sessionId?: string
  sessionFormat?: SessionFormat
  kind: MessageSendKind
  richReason?: RichMessageReason
  label?: string
}

export interface MessageChannelCheckResult {
  label: string
  sessionFormat: SessionFormat
  kind: MessageSendKind
  richReason?: RichMessageReason
  sessionId?: string
  usedInputSubmit: boolean
  /** True when the trace already contains a definitive send result (input/submit, legacy turn op, or explicit message-send commit). */
  hasDefinitiveOutcome: boolean
  legacyTurnOps: string[]
  commitOps: string[]
  metadataCommitOps: string[]
  status:
    | 'ok'
    | 'ok_legacy_loro'
    | 'allowed_legacy_rich'
    | 'forbidden_legacy_fallback'
    | 'forbidden_canonical_for_loro'
    | 'missing_input_submit'
    | 'missing_legacy_commit_for_loro'
  reportTag?: string
}

const METADATA_COMMIT_KINDS = new Set([
  'meta',
  'metadata',
  'doc_meta',
  'upsert_meta',
  'upsert_doc',
  'preference',
  'last_read'
])
const MESSAGE_COMMIT_KINDS = new Set(['turn', 'message', 'input', 'user_turn', 'send'])

function classifyCommitKind(
  rec: RawTraceRecord,
  fields: Record<string, unknown>
): 'metadata' | 'message' | 'unknown' {
  const raw =
    fields.commit_kind ??
    fields.op_kind ??
    fields.commitKind ??
    fields.scope ??
    (rec as { commit_kind?: unknown }).commit_kind
  if (typeof raw !== 'string') return 'unknown'
  const normalized = raw.trim().toLowerCase()
  if (METADATA_COMMIT_KINDS.has(normalized)) return 'metadata'
  if (MESSAGE_COMMIT_KINDS.has(normalized)) return 'message'
  return 'unknown'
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
  let sawMessageCommit = false
  const legacyTurnOps = new Set<string>()
  const commitOps = new Set<string>()
  const metadataCommitOps = new Set<string>()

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
    const isPipelineInputSubmit =
      rec.target === 'lody_diagnostics::pipeline' &&
      (fields.stage === 'input_submit' || (rec as { stage?: unknown }).stage === 'input_submit')
    const method =
      typeof rec.method === 'string'
        ? rec.method
        : typeof fields.method === 'string'
          ? fields.method
          : ''
    if ((isCompleted && method === 'input/submit') || isPipelineInputSubmit) {
      usedInputSubmit = true
    }

    for (const candidate of [rec.method, fields.method, fields.op, fields.action]) {
      if (typeof candidate !== 'string') continue
      if (isLegacyTurnFallbackOp(candidate)) {
        legacyTurnOps.add(candidate)
      }
      if (candidate === LEGACY_COMMIT_OP && isCompleted) {
        const commitClass = classifyCommitKind(rec, fields)
        if (commitClass === 'metadata') {
          metadataCommitOps.add(candidate)
        } else {
          if (commitClass === 'message') sawMessageCommit = true
          commitOps.add(candidate)
        }
      }
    }
  }

  const sortedLegacy = Array.from(legacyTurnOps).sort()
  const sortedCommits = Array.from(commitOps).sort()
  const sortedMetadataCommits = Array.from(metadataCommitOps).sort()
  const sessionFormat: SessionFormat = input.sessionFormat ?? 'roost'
  const hasDefinitiveOutcome = usedInputSubmit || sortedLegacy.length > 0 || sawMessageCommit

  // Legacy historyBackend=loro sessions stay strictly on the legacy channel (no input/submit).
  if (sessionFormat === 'loro') {
    if (usedInputSubmit) {
      return {
        label,
        sessionFormat,
        kind: input.kind,
        sessionId: input.sessionId,
        usedInputSubmit,
        hasDefinitiveOutcome: true,
        legacyTurnOps: sortedLegacy,
        commitOps: sortedCommits,
        metadataCommitOps: sortedMetadataCommits,
        status: 'forbidden_canonical_for_loro',
        reportTag: `[FORBIDDEN_CANONICAL_FOR_LORO] ${label}: legacy loro session unexpectedly emitted input/submit`
      }
    }
    if (sortedLegacy.length === 0 && sortedCommits.length === 0) {
      return {
        label,
        sessionFormat,
        kind: input.kind,
        sessionId: input.sessionId,
        usedInputSubmit,
        hasDefinitiveOutcome: false,
        legacyTurnOps: sortedLegacy,
        commitOps: sortedCommits,
        metadataCommitOps: sortedMetadataCommits,
        status: 'missing_legacy_commit_for_loro',
        reportTag: `[MISSING_LEGACY_COMMIT] ${label}: legacy loro send did not emit desktopWorkspace.commit or legacy turn op`
      }
    }
    return {
      label,
      sessionFormat,
      kind: input.kind,
      sessionId: input.sessionId,
      usedInputSubmit,
      hasDefinitiveOutcome: true,
      legacyTurnOps: sortedLegacy,
      commitOps: sortedCommits,
      metadataCommitOps: sortedMetadataCommits,
      status: 'ok_legacy_loro'
    }
  }

  // Metadata-only commits (classified via commit_kind) never count as legacy message fallbacks.
  // Untagged desktopWorkspace.commit is still treated as a fallback if input/submit never completed
  // (callers using assertSendChannel wait for a definitive send completion first).
  const fellBackToLegacy = sortedLegacy.length > 0 || (!usedInputSubmit && sortedCommits.length > 0)

  if (input.kind === 'rich') {
    if (fellBackToLegacy) {
      const ops = sortedLegacy.length > 0 ? sortedLegacy : sortedCommits
      const reason = input.richReason ?? 'mention'
      return {
        label,
        sessionFormat,
        kind: input.kind,
        richReason: reason,
        sessionId: input.sessionId,
        usedInputSubmit,
        hasDefinitiveOutcome,
        legacyTurnOps: sortedLegacy,
        commitOps: sortedCommits,
        metadataCommitOps: sortedMetadataCommits,
        status: 'allowed_legacy_rich',
        reportTag: `[LEGACY_CHANNEL_ALLOWED:${reason}] ${label}: ${ops.join(', ')}`
      }
    }
    return {
      label,
      sessionFormat,
      kind: input.kind,
      richReason: input.richReason,
      sessionId: input.sessionId,
      usedInputSubmit,
      hasDefinitiveOutcome,
      legacyTurnOps: sortedLegacy,
      commitOps: sortedCommits,
      metadataCommitOps: sortedMetadataCommits,
      status: 'ok'
    }
  }

  if (fellBackToLegacy) {
    const ops = sortedLegacy.length > 0 ? sortedLegacy : sortedCommits
    return {
      label,
      sessionFormat,
      kind: input.kind,
      sessionId: input.sessionId,
      usedInputSubmit,
      hasDefinitiveOutcome,
      legacyTurnOps: sortedLegacy,
      commitOps: sortedCommits,
      metadataCommitOps: sortedMetadataCommits,
      status: 'forbidden_legacy_fallback',
      reportTag: `[LEGACY_CHANNEL_FORBIDDEN] ${label}: ${ops.join(', ')} (usedInputSubmit=${usedInputSubmit})`
    }
  }
  if (!usedInputSubmit) {
    return {
      label,
      sessionFormat,
      kind: input.kind,
      sessionId: input.sessionId,
      usedInputSubmit,
      hasDefinitiveOutcome,
      legacyTurnOps: sortedLegacy,
      commitOps: sortedCommits,
      metadataCommitOps: sortedMetadataCommits,
      status: 'missing_input_submit',
      reportTag: `[MISSING_INPUT_SUBMIT] ${label}: plain-text send did not record input/submit`
    }
  }
  return {
    label,
    sessionFormat,
    kind: input.kind,
    sessionId: input.sessionId,
    usedInputSubmit,
    hasDefinitiveOutcome,
    legacyTurnOps: sortedLegacy,
    commitOps: sortedCommits,
    metadataCommitOps: sortedMetadataCommits,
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
  if (result.status === 'forbidden_canonical_for_loro') {
    throw new Error(
      `Legacy loro message "${result.label}" unexpectedly emitted input/submit: ${result.reportTag}`
    )
  }
  if (result.status === 'missing_legacy_commit_for_loro') {
    throw new Error(
      `Legacy loro message "${result.label}" did not emit a legacy commit/turn op: ${result.reportTag}`
    )
  }
  return result
}
