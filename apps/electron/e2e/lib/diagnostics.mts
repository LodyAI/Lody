import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { arch, cpus, freemem, loadavg, platform, release, totalmem } from 'node:os'
import type { FaultEventRecord, ProxyRequestRecord } from './fault-proxy.mts'
import { redactText, redactValue } from './redact.mts'

export interface PipelineStageEvent {
  tsMs: number
  tsIso: string
  source: 'ui' | 'app-server' | 'remote-daemon' | 'acp' | 'proxy' | 'backend'
  stage: string
  sessionId?: string
  inputId?: string
  marker?: string
  detail?: Record<string, unknown>
}

/**
 * Reads a scripted-ACP JSONL event log strictly: refuses empty paths or missing files
 * instead of silently returning `[]` and masking miswired external backends.
 */
export async function readAcpEventsFile<T = Record<string, unknown>>(
  eventLogPath: string
): Promise<T[]> {
  if (!eventLogPath || !eventLogPath.trim()) {
    throw new Error(
      'ACP event log path is empty — refusing to treat missing log path as zero events'
    )
  }
  if (!existsSync(eventLogPath)) {
    throw new Error(
      `ACP event log file does not exist: ${eventLogPath} — refusing to treat missing log as zero events`
    )
  }
  const raw = await readFile(eventLogPath, 'utf8')
  return raw
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as T]
      } catch {
        return []
      }
    })
}

export interface TimelineCorrelation {
  correlationKey: string
  sessionId?: string
  inputId?: string
  marker?: string
  stagesSeen: string[]
  lastStage: string
  lastTsMs: number
  stalledMs: number
  missingStages: string[]
}

export interface DiagnosisReport {
  generatedAt: string
  referenceTsMs: number
  totalEvents: number
  correlations: TimelineCorrelation[]
  primaryStall: TimelineCorrelation | null
  lastAcpEvent: PipelineStageEvent | null
  lastProxyRequests: PipelineStageEvent[]
  envFaultReason: string | null
  failureError: string | null
  summary: string
}

const CANONICAL_STAGE_ORDER = [
  'ui_send_click',
  'input_submit',
  'create_publish',
  'sync_meta_upload',
  'dispatch_rpc',
  'runner_offer',
  'acp_session_new',
  'session-new',
  'acp_prompt_send',
  'prompt-start',
  'prompt-end',
  'ui_reply_visible'
] as const

export async function waitForCondition<T>(
  description: string,
  check: () => Promise<T> | T,
  options: {
    timeoutMs: number
    pollMs?: number
    getState?: () => Promise<unknown> | unknown
    isDone?: (value: T) => boolean
  }
): Promise<T> {
  const startedMs = Date.now()
  const pollMs = options.pollMs ?? 100
  const isDone = options.isDone ?? ((value: T) => Boolean(value))
  let lastError: unknown
  let lastValue: T | undefined

  while (true) {
    try {
      lastValue = await check()
      lastError = undefined
      if (isDone(lastValue)) return lastValue
    } catch (error) {
      lastError = error
    }
    const elapsedMs = Date.now() - startedMs
    if (elapsedMs >= options.timeoutMs) {
      let stateSnapshot: unknown = undefined
      if (options.getState) {
        try {
          stateSnapshot = redactValue(await options.getState())
        } catch (stateErr) {
          stateSnapshot = { stateError: redactText(String(stateErr)) }
        }
      }
      const details = {
        waitingFor: description,
        elapsedMs,
        timeoutMs: options.timeoutMs,
        lastValue: redactValue(lastValue),
        lastError: lastError !== undefined ? redactText(String(lastError)) : undefined,
        actualState: stateSnapshot
      }
      throw new Error(
        `Timed out after ${elapsedMs}ms (budget ${options.timeoutMs}ms) waiting for: ${description}\nActual state: ${JSON.stringify(details, null, 2)}`
      )
    }
    const remaining = options.timeoutMs - elapsedMs
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(pollMs, Math.max(10, remaining)))
    )
  }
}

/**
 * Explicitly marks a bounded wait used ONLY to verify that an unwanted event
 * (e.g. duplicate prompt dispatch after recovery) does NOT occur.
 */
export async function observeAbsenceWindow(
  durationMs: number,
  reason: string,
  onRecord?: (ev: PipelineStageEvent) => void
): Promise<void> {
  const startedMs = Date.now()
  onRecord?.({
    tsMs: startedMs,
    tsIso: new Date(startedMs).toISOString(),
    source: 'ui',
    stage: 'absence_window_start',
    detail: { durationMs, reason }
  })
  await new Promise<void>((resolve) => setTimeout(resolve, durationMs))
  const endedMs = Date.now()
  onRecord?.({
    tsMs: endedMs,
    tsIso: new Date(endedMs).toISOString(),
    source: 'ui',
    stage: 'absence_window_end',
    detail: { durationMs, elapsedMs: endedMs - startedMs, reason }
  })
}

export function readGitInfo(cwd: string): { commit: string; dirty: boolean } {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    return { commit, dirty: status.length > 0 }
  } catch {
    return { commit: 'unknown', dirty: false }
  }
}

export function collectEnvironmentInfo(extra: Record<string, unknown>): Record<string, unknown> {
  const totalMemMb = Math.round(totalmem() / (1024 * 1024))
  const freeMemMb = Math.round(freemem() / (1024 * 1024))
  return redactValue({
    collectedAt: new Date().toISOString(),
    os: { platform: platform(), release: release(), arch: arch() },
    nodeVersion: process.version,
    cpuCount: cpus().length,
    loadavg: loadavg(),
    memoryMb: { total: totalMemMb, free: freeMemMb, used: totalMemMb - freeMemMb },
    ...extra
  }) as Record<string, unknown>
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function escapePlaywrightGrep(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function formatRerunCommand(params: {
  seed: string
  backend: 'mock' | 'external'
  externalConfigPath?: string
  spec: string
  grep: string
  appServerBin: string
  rustCliBin: string
  scriptedAcpBin: string
  electronDir: string
  commit: string
  replayFaultsPath?: string
}): string {
  const args = [
    'node',
    '--no-use-env-proxy',
    '--import',
    './apps/electron/scripts/node-test-ts-resolve.mjs',
    './apps/electron/e2e/run-cloud-acceptance.mts',
    '--seed',
    params.seed,
    '--backend',
    params.backend,
    ...(params.backend === 'external' && params.externalConfigPath
      ? ['--external-config', params.externalConfigPath]
      : []),
    '--spec',
    params.spec,
    '--grep',
    escapePlaywrightGrep(params.grep),
    '--app-server-bin',
    params.appServerBin,
    '--rust-cli-bin',
    params.rustCliBin,
    '--scripted-acp-bin',
    params.scriptedAcpBin,
    '--electron-dir',
    params.electronDir,
    '--commit',
    params.commit,
    ...(params.replayFaultsPath ? ['--replay-faults', params.replayFaultsPath] : [])
  ]
  return args.map(shellQuote).join(' ')
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function extractDaemonPipelineEvents(
  source: 'app-server' | 'remote-daemon',
  lines: readonly string[]
): PipelineStageEvent[] {
  const out: PipelineStageEvent[] = []
  for (const line of lines) {
    if (!line) continue
    let rec: Record<string, unknown>
    try {
      rec = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const target = typeof rec.target === 'string' ? rec.target : ''
    const fields =
      rec.fields && typeof rec.fields === 'object'
        ? (rec.fields as Record<string, unknown>)
        : undefined
    const isPipeline = target === 'lody_diagnostics::pipeline'
    const message = typeof rec.message === 'string' ? rec.message : ''
    const isTurnDispatchStep = message === 'turn_dispatch_step'
    const isRelevantDispatch =
      target.includes('router_dispatch') &&
      (message.includes('input/submit') ||
        String(rec.method ?? fields?.method ?? '') === 'input/submit')
    if (!isPipeline && !isTurnDispatchStep && !isRelevantDispatch) continue
    const tsMs = parseTimestampMs(rec.timestamp ?? rec.ts_ms ?? rec.ts ?? fields?.ts_ms)
    if (tsMs === null) continue
    const rawStep =
      typeof (fields?.step ?? rec.step) === 'string' ? String(fields?.step ?? rec.step) : ''
    const stage =
      typeof (fields?.stage ?? rec.stage) === 'string'
        ? String(fields?.stage ?? rec.stage)
        : isTurnDispatchStep
          ? rawStep === 'send_prompt_blocks_done'
            ? 'acp_prompt_send'
            : rawStep || 'turn_dispatch_step'
          : isRelevantDispatch
            ? 'rpc_dispatch'
            : message || 'daemon_event'
    const sessionId =
      typeof (fields?.session_id ?? rec.session_id ?? fields?.acp_session_id) === 'string'
        ? String(fields?.session_id ?? rec.session_id ?? fields?.acp_session_id)
        : undefined
    const inputId =
      typeof (fields?.input_id ?? rec.input_id ?? fields?.turn_id ?? rec.turn_id) === 'string'
        ? String(fields?.input_id ?? rec.input_id ?? fields?.turn_id ?? rec.turn_id)
        : undefined
    out.push({
      tsMs,
      tsIso: new Date(tsMs).toISOString(),
      source,
      stage,
      sessionId,
      inputId,
      detail: redactValue({ target, ...(fields ?? {}) }) as Record<string, unknown>
    })
  }
  return out
}

export function buildMergedTimeline(input: {
  uiEvents?: readonly PipelineStageEvent[]
  daemonLines?: readonly string[]
  remoteDaemonLines?: readonly string[]
  acpEvents?: readonly Record<string, unknown>[]
  proxyRequests?: readonly ProxyRequestRecord[]
  faultEvents?: readonly FaultEventRecord[]
  backendEvents?: readonly PipelineStageEvent[]
  failureError?: string | null
  referenceTsMs?: number
}): { events: PipelineStageEvent[]; diagnosis: DiagnosisReport } {
  const events: PipelineStageEvent[] = []
  events.push(...(input.uiEvents ?? []))
  events.push(...extractDaemonPipelineEvents('app-server', input.daemonLines ?? []))
  events.push(...extractDaemonPipelineEvents('remote-daemon', input.remoteDaemonLines ?? []))

  for (const acp of input.acpEvents ?? []) {
    const tsMs = parseTimestampMs(acp.ts_ms ?? acp.ts) ?? 0
    events.push({
      tsMs,
      tsIso: tsMs > 0 ? new Date(tsMs).toISOString() : 'unknown',
      source: 'acp',
      stage: typeof acp.event === 'string' ? acp.event : 'acp_event',
      sessionId: typeof acp.session_id === 'string' ? acp.session_id : undefined,
      marker: typeof acp.marker === 'string' ? acp.marker : undefined,
      detail: redactValue({
        pid: acp.pid,
        mode: acp.mode,
        outcome: acp.outcome,
        stop_reason: acp.stop_reason
      }) as Record<string, unknown>
    })
  }

  for (const req of input.proxyRequests ?? []) {
    events.push({
      tsMs: req.tsMs,
      tsIso: req.tsIso,
      source: 'proxy',
      stage: `proxy:${req.method} ${req.path}`,
      detail: {
        seq: req.seq,
        kind: req.kind,
        status: req.status,
        durationMs: req.durationMs,
        faultAction: req.faultAction
      }
    })
  }

  for (const fault of input.faultEvents ?? []) {
    events.push({
      tsMs: fault.tsMs,
      tsIso: fault.tsIso,
      source: 'proxy',
      stage: `fault:${fault.kind}:${fault.action}`,
      detail: {
        ruleId: fault.ruleId,
        path: fault.path,
        droppedSockets: fault.droppedSockets,
        reason: fault.reason
      }
    })
  }

  events.push(...(input.backendEvents ?? []))

  events.sort((a, b) => a.tsMs - b.tsMs)

  const referenceTsMs =
    input.referenceTsMs ??
    Math.max(Date.now(), events.length > 0 ? events[events.length - 1]!.tsMs : 0)

  const groups = new Map<
    string,
    {
      sessionId?: string
      inputId?: string
      marker?: string
      hasNonProbeAcp: boolean
      hasProbeAcp: boolean
      stages: Array<{ stage: string; tsMs: number }>
    }
  >()

  for (const ev of events) {
    if (ev.source === 'proxy' || ev.stage.startsWith('absence_window_')) continue
    const isProbeAcpEvent = ev.source === 'acp' && ev.detail?.mode === 'probe'
    // Find an existing correlation sharing inputId, marker, or sessionId (when not a distinct message).
    // A new ui_send_click with its own marker or inputId always starts a new message correlation.
    const startsNewMessage = ev.stage === 'ui_send_click' && Boolean(ev.marker || ev.inputId)
    let key: string | undefined
    if (ev.inputId && groups.has(ev.inputId)) key = ev.inputId
    else if (ev.marker && groups.has(ev.marker)) key = ev.marker
    else if (ev.sessionId && !startsNewMessage) {
      for (const [candidateKey, g] of groups.entries()) {
        if (g.sessionId !== ev.sessionId) continue
        const inputConflict = Boolean(ev.inputId && g.inputId && g.inputId !== ev.inputId)
        const markerConflict = Boolean(ev.marker && g.marker && g.marker !== ev.marker)
        if (!inputConflict && !markerConflict) {
          key = candidateKey
          break
        }
      }
    }
    key ??= ev.inputId || ev.marker || ev.sessionId
    if (!key) continue
    const existing = groups.get(key) ?? {
      sessionId: ev.sessionId,
      inputId: ev.inputId,
      marker: ev.marker,
      hasNonProbeAcp: false,
      hasProbeAcp: false,
      stages: []
    }
    if (!existing.sessionId && ev.sessionId) existing.sessionId = ev.sessionId
    if (!existing.inputId && ev.inputId) existing.inputId = ev.inputId
    if (!existing.marker && ev.marker) existing.marker = ev.marker
    if (ev.source === 'acp') {
      if (isProbeAcpEvent) existing.hasProbeAcp = true
      else existing.hasNonProbeAcp = true
    }
    existing.stages.push({ stage: ev.stage, tsMs: ev.tsMs })
    groups.set(key, existing)
  }

  const probeOnlyKeys = new Set<string>()
  for (const [key, g] of groups.entries()) {
    const hasMessageStage = g.stages.some(
      (s) =>
        s.stage === 'ui_send_click' ||
        s.stage === 'input_submit' ||
        s.stage === 'acp_prompt_send' ||
        s.stage === 'prompt-start'
    )
    if (!hasMessageStage && g.hasProbeAcp && !g.hasNonProbeAcp) {
      probeOnlyKeys.add(key)
    }
  }

  const correlations: TimelineCorrelation[] = Array.from(groups.entries()).map(([key, g]) => {
    const stagesSeen = Array.from(new Set(g.stages.map((s) => s.stage)))
    const last = g.stages[g.stages.length - 1]!
    const lastKnownIdx = CANONICAL_STAGE_ORDER.reduce((best, stage, idx) => {
      return stagesSeen.includes(stage) ? Math.max(best, idx) : best
    }, -1)
    const missingStages =
      lastKnownIdx >= 0
        ? CANONICAL_STAGE_ORDER.slice(lastKnownIdx + 1).filter((s) => !stagesSeen.includes(s))
        : [...CANONICAL_STAGE_ORDER]
    const stalledMs = last.tsMs > 0 ? Math.max(0, referenceTsMs - last.tsMs) : 0
    return {
      correlationKey: key,
      sessionId: g.sessionId,
      inputId: g.inputId,
      marker: g.marker,
      stagesSeen,
      lastStage: last.stage,
      lastTsMs: last.tsMs,
      stalledMs,
      missingStages
    }
  })

  // Track the latest confirmed ui_reply_visible per sessionId so a turn-ID-keyed
  // daemon event (e.g. acp_prompt_send) is not falsely reported as stalled when
  // its session already rendered a reply afterward.
  const latestUiReplyBySession = new Map<string, number>()
  for (const ev of events) {
    if (ev.stage === 'ui_reply_visible' && ev.sessionId && ev.tsMs > 0) {
      const prev = latestUiReplyBySession.get(ev.sessionId) ?? 0
      if (ev.tsMs > prev) latestUiReplyBySession.set(ev.sessionId, ev.tsMs)
    }
  }

  // Prefer incomplete message correlations (those that haven't reached ui_reply_visible) sorted by staleness.
  // Exclude empty ACP capability-probe sessions (mode: "probe") from stall reporting.
  const incomplete = correlations
    .filter((c) => {
      if (probeOnlyKeys.has(c.correlationKey)) return false
      if (c.stagesSeen.includes('ui_reply_visible')) return false
      if (
        !c.stagesSeen.includes('ui_send_click') &&
        c.sessionId &&
        c.lastTsMs > 0 &&
        (latestUiReplyBySession.get(c.sessionId) ?? 0) >= c.lastTsMs
      ) {
        return false
      }
      return true
    })
    .sort((a, b) => b.stalledMs - a.stalledMs)
  const isMessageLevel = (c: TimelineCorrelation) =>
    c.stagesSeen.some(
      (s) =>
        s === 'ui_send_click' ||
        s === 'input_submit' ||
        s === 'acp_prompt_send' ||
        s === 'prompt-start'
    )
  const incompleteUiMessages = incomplete.filter((c) => c.stagesSeen.includes('ui_send_click'))
  const incompleteMessages = incomplete.filter(isMessageLevel)
  const primaryStall = incompleteUiMessages[0] ?? incompleteMessages[0] ?? incomplete[0] ?? null

  const acpOnly = events.filter((e) => e.source === 'acp')
  const nonProbeAcp = acpOnly.filter((e) => e.detail?.mode !== 'probe')
  const lastAcpEvent = nonProbeAcp.length > 0 ? nonProbeAcp[nonProbeAcp.length - 1]! : null
  const lastProxyRequests = events.filter((e) => e.source === 'proxy').slice(-10)

  const envFaultEvent = events.find((e) => e.stage === 'memory_pressure_blocked')
  const envFaultReason = envFaultEvent ? 'memory_pressure_blocked' : null
  const failureError = input.failureError?.trim() ? redactText(input.failureError.trim()) : null
  const failureHeadline = failureError
    ? failureError
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 3)
        .join(' | ')
    : null

  let summary = 'No correlated pipeline events were captured.'
  if (envFaultReason === 'memory_pressure_blocked') {
    const stallMs =
      envFaultEvent && envFaultEvent.tsMs > 0 ? Math.max(0, referenceTsMs - envFaultEvent.tsMs) : 0
    summary = `[ENV_FAULT: memory_pressure_blocked] Turn dispatch refused due to memory pressure (stalled ${(stallMs / 1000).toFixed(1)}s). Not counted as product failure or pass.`
  } else if (primaryStall) {
    const stallSec = (primaryStall.stalledMs / 1000).toFixed(1)
    summary = `Last reached stage: "${primaryStall.lastStage}" (key=${primaryStall.correlationKey}), stalled for ${stallSec}s (${primaryStall.stalledMs}ms). Missing downstream stages: ${primaryStall.missingStages.join(' -> ') || 'none'}.`
    if (lastAcpEvent) {
      const acpStallSec =
        lastAcpEvent.tsMs > 0
          ? (Math.max(0, referenceTsMs - lastAcpEvent.tsMs) / 1000).toFixed(1)
          : 'unknown'
      summary += ` Last ACP event: "${lastAcpEvent.stage}" (stalled ${acpStallSec}s${lastAcpEvent.marker ? `, marker=${lastAcpEvent.marker}` : ''}).`
    }
    if (failureHeadline) {
      summary += ` Failure: ${failureHeadline}`
    }
  } else if (failureHeadline) {
    summary = `Failed with assertion/step error (no message pipeline stall detected): ${failureHeadline}`
  } else if (lastAcpEvent) {
    const stallMs = lastAcpEvent.tsMs > 0 ? Math.max(0, referenceTsMs - lastAcpEvent.tsMs) : 0
    summary = `No message-correlated events; last ACP event: "${lastAcpEvent.stage}" stalled for ${(stallMs / 1000).toFixed(1)}s.`
  }

  return {
    events,
    diagnosis: {
      generatedAt: new Date().toISOString(),
      referenceTsMs,
      totalEvents: events.length,
      correlations,
      primaryStall,
      lastAcpEvent,
      lastProxyRequests,
      envFaultReason,
      failureError,
      summary
    }
  }
}

export function renderDiagnosisMarkdown(diagnosis: DiagnosisReport, rerunCommand?: string): string {
  const lines: string[] = [
    '# Failure Diagnosis',
    '',
    `- Generated: ${diagnosis.generatedAt}`,
    `- Summary: ${diagnosis.summary}`,
    ''
  ]
  if (diagnosis.failureError) {
    lines.push('## Failure Error', '', '```text', diagnosis.failureError, '```', '')
  }
  if (rerunCommand) {
    lines.push('## Repro Command', '', '```bash', rerunCommand, '```', '')
  }
  if (diagnosis.correlations.length > 0) {
    lines.push('## Pipeline Correlations', '')
    for (const c of diagnosis.correlations) {
      lines.push(
        `- **${c.correlationKey}**: last=\`${c.lastStage}\`, stalled=${(c.stalledMs / 1000).toFixed(1)}s, seen=[${c.stagesSeen.join(' -> ')}], missing=[${c.missingStages.join(' -> ')}]`
      )
    }
    lines.push('')
  }
  if (diagnosis.lastProxyRequests.length > 0) {
    lines.push('## Recent Proxy / Fault Events', '')
    for (const r of diagnosis.lastProxyRequests) {
      lines.push(`- \`${r.tsIso}\` \`${r.stage}\` ${JSON.stringify(r.detail ?? {})}`)
    }
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}
