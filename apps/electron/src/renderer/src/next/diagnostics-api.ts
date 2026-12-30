export const DIAGNOSTICS_DEFAULT_LIMIT = 15
export const DIAGNOSTICS_MAX_LIMIT = 50

export interface DiagnosticsEvent {
  atMs: number
  category: string
  code: string
}

export interface DiagnosticsSummary {
  op: 'summary'
  activeWindows: number
  recentCount: number
  truncated: boolean
  events: DiagnosticsEvent[]
}

export interface DiagnosticsRequest {
  op: 'summary'
  limit: number
}

export type DiagnosticsCall = <T>(action: string, data: unknown) => Promise<T>

const codes = new Map<string, readonly string[]>([
  ['rpc', ['rpc_error', 'slow_rpc']],
  ['shutdown', ['shutdown_drain_timeout', 'shutdown_busy', 'shutdown_accepted']],
  ['connection', ['connection_dropped']],
  ['desktop_host', ['host_preempted']],
  ['handshake', ['connection_ready', 'auth_rejected']],
  ['outbound_queue', ['backpressure_busy', 'payload_too_large']],
  ['dispatch', ['in_flight_limit_exceeded']],
  ['transport', ['read_buffer_overflow', 'wire_reassembly_rejected', 'wire_decode_rejected']],
  ['other', []]
])

export function clampDiagnosticsLimit(limit = DIAGNOSTICS_DEFAULT_LIMIT): number {
  if (!Number.isFinite(limit)) return DIAGNOSTICS_DEFAULT_LIMIT
  return Math.min(DIAGNOSTICS_MAX_LIMIT, Math.max(1, Math.trunc(limit)))
}

function isCount(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0
}

/** Validates and bounds a `nextDiagnostics` summary payload to safe enum fields only. */
export function parseDiagnosticsSummary(
  raw: unknown,
  limit = DIAGNOSTICS_DEFAULT_LIMIT
): DiagnosticsSummary | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const { activeWindows, recentCount, truncated } = record
  if (
    record.op !== 'summary' ||
    !isCount(activeWindows) ||
    !isCount(recentCount) ||
    typeof truncated !== 'boolean' ||
    !Array.isArray(record.events) ||
    record.events.length !== Math.min(recentCount, clampDiagnosticsLimit(limit)) ||
    truncated !== recentCount > record.events.length
  ) {
    return null
  }
  const events: DiagnosticsEvent[] = []
  for (const item of record.events) {
    if (!item || typeof item !== 'object') return null
    const ev = item as Record<string, unknown>
    if (
      !isCount(ev.atMs) ||
      ev.atMs > 8_640_000_000_000_000 ||
      typeof ev.category !== 'string' ||
      typeof ev.code !== 'string' ||
      !codes.has(ev.category) ||
      (ev.code !== 'other' && !codes.get(ev.category)?.includes(ev.code))
    ) {
      return null
    }
    events.push({ atMs: ev.atMs, category: ev.category, code: ev.code })
  }
  return { op: 'summary', activeWindows, recentCount, truncated, events }
}

export async function fetchDiagnosticsSummary(
  call: DiagnosticsCall,
  limit = DIAGNOSTICS_DEFAULT_LIMIT
): Promise<DiagnosticsSummary> {
  const bounded = clampDiagnosticsLimit(limit)
  const req: DiagnosticsRequest = { op: 'summary', limit: bounded }
  const raw = await call<unknown>('nextDiagnostics', req)
  const parsed = parseDiagnosticsSummary(raw, bounded)
  if (!parsed) throw new Error('invalid_diagnostics_summary')
  return parsed
}

export function formatDiagnosticsTime(atMs: number): string {
  if (!isCount(atMs) || atMs === 0 || atMs > 8_640_000_000_000_000) return '—'
  return new Date(atMs).toLocaleTimeString()
}
