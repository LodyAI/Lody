import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

export const SYNC_TRACE_VERSION = 1 as const;
export const SYNC_LOGS_DIR_NAME = 'sync-logs';
export const SYNC_LOG_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const SYNC_LOG_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.zst)?$/;

export const SYNC_TRACE_NET_KINDS = [
  'wifi',
  'cellular',
  'constrained',
  'offline',
  'unknown',
] as const;
export type SyncNetKind = (typeof SYNC_TRACE_NET_KINDS)[number];

export const SYNC_TRACE_TRIGGERS = [
  'catch_up',
  'live',
  'manual',
  'retry',
  'snapshot_fallback',
] as const;
export type SyncPullTrigger = (typeof SYNC_TRACE_TRIGGERS)[number];

export const SYNC_TRACE_TRANSPORTS = ['http', 'ws', 'sse', 'long_poll'] as const;
export type SyncTransport = (typeof SYNC_TRACE_TRANSPORTS)[number];

export const SYNC_TRACE_LIVE_MODES = ['ws', 'sse', 'long_poll', 'stopped'] as const;
export type SyncLiveMode = (typeof SYNC_TRACE_LIVE_MODES)[number];

export const SYNC_TRACE_GUARD_KINDS = [
  'retry_budget_req',
  'retry_budget_byte',
  'singleflight_hit',
  'cursor_fence_drop',
  'snapshot_410_cooldown',
  'auth_circuit_open',
] as const;
export type SyncGuardKind = (typeof SYNC_TRACE_GUARD_KINDS)[number];

export const SYNC_TRACE_LIFECYCLE_KINDS = [
  'app_foreground',
  'app_background',
  'network_switch',
  'engine_start',
  'engine_suspend',
  'engine_resume',
  'log_dropped',
  'daily_cap_reached',
] as const;
export type SyncLifecycleKind = (typeof SYNC_TRACE_LIFECYCLE_KINDS)[number];

export const SYNC_TRACE_ERROR_CODES = [
  'connect_timeout',
  'header_timeout',
  'body_idle_timeout',
  'low_speed_abort',
  'cancelled',
  'tls_untrusted',
  'network_reset',
  'http_401',
  'http_403',
  'http_410',
  'http_429',
  'http_4xx',
  'http_5xx',
  'auth_same_token_circuit',
  'decrypt_failed',
  'bad_signature',
  'unadmitted_writer',
  'missing_key',
  'no_provider',
  'unknown',
] as const;
export type SyncErrorCode = (typeof SYNC_TRACE_ERROR_CODES)[number];

export const SYNC_TRACE_EVENT_TYPES = [
  'pull_start',
  'pull_ok',
  'pull_abort',
  'push_ok',
  'push_fail',
  'live_state',
  'live_summary',
  'guard_triggered',
  'lifecycle',
] as const;
export type SyncTraceEventType = (typeof SYNC_TRACE_EVENT_TYPES)[number];

const NET_KIND_SET = new Set<string>(SYNC_TRACE_NET_KINDS);
const TRIGGER_SET = new Set<string>(SYNC_TRACE_TRIGGERS);
const TRANSPORT_SET = new Set<string>(SYNC_TRACE_TRANSPORTS);
const LIVE_MODE_SET = new Set<string>(SYNC_TRACE_LIVE_MODES);
const GUARD_KIND_SET = new Set<string>(SYNC_TRACE_GUARD_KINDS);
const LIFECYCLE_KIND_SET = new Set<string>(SYNC_TRACE_LIFECYCLE_KINDS);
const ERROR_CODE_SET = new Set<string>(SYNC_TRACE_ERROR_CODES);

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

interface SyncTraceBaseEvent {
  v: 1;
  ts: number;
  ev: SyncTraceEventType;
  ns?: string;
  stream?: string;
  net?: SyncNetKind;
}

export type SyncTraceEvent =
  | (SyncTraceBaseEvent & {
      ev: 'pull_start';
      trig: SyncPullTrigger;
      from?: unknown;
      gen?: unknown;
      sf_waiters?: number;
    })
  | (SyncTraceBaseEvent & {
      ev: 'pull_ok';
      trig: SyncPullTrigger;
      from?: unknown;
      to?: unknown;
      rx: number;
      useful: number;
      dup: number;
      vv_adv: boolean;
      dur_ms: number;
      transport: SyncTransport;
    })
  | (SyncTraceBaseEvent & {
      ev: 'pull_abort';
      trig: SyncPullTrigger;
      from?: unknown;
      rx: number;
      committed: boolean;
      reason: SyncErrorCode;
      http_status?: number;
      attempt: number;
      backoff_ms?: number;
      retry_after_ms?: number;
    })
  | (SyncTraceBaseEvent & {
      ev: 'push_ok' | 'push_fail';
      tx: number;
      items: number;
      dur_ms: number;
      reason?: SyncErrorCode;
      http_status?: number;
      attempt?: number;
      backoff_ms?: number;
    })
  | (SyncTraceBaseEvent & {
      ev: 'live_state';
      from_mode?: SyncLiveMode;
      to_mode: SyncLiveMode;
      reason: string;
    })
  | (SyncTraceBaseEvent & {
      ev: 'live_summary';
      window_ms: number;
      frames: number;
      rx: number;
      useful: number;
      dup: number;
    })
  | (SyncTraceBaseEvent & {
      ev: 'guard_triggered';
      kind: SyncGuardKind;
      drop_bytes?: number;
    })
  | (SyncTraceBaseEvent & {
      ev: 'lifecycle';
      kind: SyncLifecycleKind;
      count?: number;
    });

export interface CausalTimelineEntry {
  ts: number;
  ev: SyncTraceEventType;
  kind: string;
  detail: string;
  cause?: string;
  rx?: number;
  useful?: number;
  dup?: number;
  tx?: number;
  dur_ms?: number;
  reason?: string;
  net?: SyncNetKind;
}

export type SyncDiagnosisCode =
  | 'body_idle_timeout_retry_loss'
  | 'http_410_snapshot_fallback_loop'
  | 'vv_adv_false_pull_loop'
  | 'live_state_reconnect_churn'
  | 'guard_triggered'
  | 'auth_failure'
  | 'rate_limited'
  | 'crypto_open_failure'
  | 'log_dropped';

export interface SyncLogDiagnosis {
  code: SyncDiagnosisCode;
  severity: 'high' | 'medium' | 'info';
  stream_id: string | null;
  summary: string;
  evidence: Record<string, number | string | Record<string, number>>;
}

export interface StreamSyncSummary {
  stream_id: string;
  ns?: string;
  total_rx_bytes: number;
  useful_bytes: number;
  dup_bytes: number;
  aborted_rx_bytes: number;
  wasted_bytes: number;
  amplification_ratio: number;
  total_tx_bytes: number;
  pull_start_count: number;
  pull_ok_count: number;
  pull_abort_count: number;
  vv_adv_false_count: number;
  push_ok_count: number;
  push_fail_count: number;
  live_state_transitions: number;
  live_state_downgrades: number;
  guard_triggered: Record<string, number>;
  error_code_distribution: Record<string, number>;
  diagnoses: SyncLogDiagnosis[];
  timeline: CausalTimelineEntry[];
  timeline_truncated: boolean;
}

export interface SyncLogReport {
  version: 1;
  files_analyzed: string[];
  filter_stream: string | null;
  total_lines: number;
  parsed_events: number;
  skipped_lines: number;
  time_range: {
    start_ts: number | null;
    end_ts: number | null;
    duration_ms: number;
  };
  stream_count: number;
  total_rx_bytes: number;
  useful_bytes: number;
  dup_bytes: number;
  aborted_rx_bytes: number;
  amplification_ratio: number;
  total_tx_bytes: number;
  pull_counts: {
    start: number;
    ok: number;
    abort: number;
    vv_adv_false: number;
  };
  push_counts: {
    ok: number;
    fail: number;
    items: number;
  };
  guard_triggered: Record<string, number>;
  guard_drop_bytes: number;
  error_code_distribution: Record<string, number>;
  live_state_transitions: number;
  live_state_downgrades: number;
  lifecycle_counts: Record<string, number>;
  top_streams: StreamSyncSummary[];
  global_diagnoses: SyncLogDiagnosis[];
  global_timeline: CausalTimelineEntry[];
  global_timeline_truncated: boolean;
}

export interface AnalyzeSyncLogOptions {
  stream?: string;
  top?: number;
  maxTimelinePerStream?: number;
  zstdDecompressFallback?: (filePath: string) => Readable;
}

export interface ResolveSyncLogInputOptions {
  syncLogsDir: string;
  date?: string;
  file?: string;
  now?: Date;
}

export interface ExportSyncLogOptions {
  syncLogsDir: string;
  dest: string;
  date?: string;
  file?: string;
  now?: Date;
  zstdCompressFallback?: (source: Readable, destPath: string) => Promise<void>;
}

export interface ExportSyncLogResult {
  sourcePath: string;
  destPath: string;
  sourceCompressed: boolean;
  bytesWritten: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isOptionalNonNegativeNumber(value: unknown): value is number | undefined {
  return value === undefined || isNonNegativeNumber(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isValidEnumValue<T extends string>(value: unknown, valid: Set<string>): value is T {
  return typeof value === 'string' && valid.has(value);
}

/**
 * Validates `YYYY-MM-DD` date strings strictly to block path traversal and impossible calendar dates.
 */
export function assertValidSyncLogDate(date: string): string {
  if (!SYNC_LOG_DATE_PATTERN.test(date)) {
    throw new Error(`Invalid --date "${date}". Expected YYYY-MM-DD.`);
  }
  const [yearPart, monthPart, dayPart] = date.split('-');
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${date}". Expected YYYY-MM-DD.`);
  }
  return date;
}

function assertPathWithinDirectory(rootDir: string, candidatePath: string): string {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Refusing path outside sync log directory: ${candidatePath}`);
  }
  return resolvedCandidate;
}

function formatUtcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function formatLocalDate(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fsPromises.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves sync-log files from `--file`, `--date`, or the latest available file in `syncLogsDir`.
 */
export async function resolveSyncLogInputFiles(
  options: ResolveSyncLogInputOptions
): Promise<{ files: string[]; date?: string }> {
  if (options.file && options.date) {
    throw new Error('Pass either --file or --date, not both.');
  }

  if (options.file) {
    const resolved = path.resolve(options.file);
    if (!(await isExistingFile(resolved))) {
      throw new Error(`Sync log file does not exist: ${resolved}`);
    }
    return { files: [resolved] };
  }

  const syncLogsDir = path.resolve(options.syncLogsDir);
  if (options.date) {
    const date = assertValidSyncLogDate(options.date);
    const zstPath = assertPathWithinDirectory(
      syncLogsDir,
      path.join(syncLogsDir, `${date}.jsonl.zst`)
    );
    const rawPath = assertPathWithinDirectory(syncLogsDir, path.join(syncLogsDir, `${date}.jsonl`));
    const files: string[] = [];
    if (await isExistingFile(zstPath)) files.push(zstPath);
    if (await isExistingFile(rawPath)) files.push(rawPath);
    if (files.length === 0) {
      throw new Error(`No sync log found for ${date} in ${syncLogsDir}`);
    }
    return { files, date };
  }

  const now = options.now ?? new Date();
  for (const candidateDate of [formatUtcDate(now), formatLocalDate(now)]) {
    const zstPath = assertPathWithinDirectory(
      syncLogsDir,
      path.join(syncLogsDir, `${candidateDate}.jsonl.zst`)
    );
    const rawPath = assertPathWithinDirectory(
      syncLogsDir,
      path.join(syncLogsDir, `${candidateDate}.jsonl`)
    );
    const found: string[] = [];
    if (await isExistingFile(zstPath)) found.push(zstPath);
    if (await isExistingFile(rawPath)) found.push(rawPath);
    if (found.length > 0) {
      return { files: found, date: candidateDate };
    }
  }

  let entries: fs.Dirent[];
  try {
    entries = await fsPromises.readdir(syncLogsDir, { withFileTypes: true });
  } catch {
    throw new Error(`Sync log directory does not exist: ${syncLogsDir}`);
  }

  const datedFiles: Array<{ date: string; path: string; compressed: boolean }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = SYNC_LOG_FILE_PATTERN.exec(entry.name);
    if (!match?.[1]) continue;
    datedFiles.push({
      date: match[1],
      path: path.join(syncLogsDir, entry.name),
      compressed: match[2] !== undefined,
    });
  }

  if (datedFiles.length === 0) {
    throw new Error(`No sync log files found in ${syncLogsDir}`);
  }

  datedFiles.sort(
    (a, b) => b.date.localeCompare(a.date) || Number(b.compressed) - Number(a.compressed)
  );
  const latestDate = datedFiles[0]?.date;
  const latestFiles = datedFiles
    .filter((entry) => entry.date === latestDate)
    .sort((a, b) => Number(b.compressed) - Number(a.compressed))
    .map((entry) => entry.path);

  return { files: latestFiles, date: latestDate };
}

/**
 * Parses and validates one `sync_trace_v1` JSON line. Returns `null` for malformed lines.
 */
export function parseSyncTraceLine(line: string): SyncTraceEvent | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isPlainRecord(raw)) return null;
  if (raw.v !== SYNC_TRACE_VERSION) return null;
  if (!isNonNegativeNumber(raw.ts)) return null;
  if (!isOptionalString(raw.ns) || !isOptionalString(raw.stream)) return null;
  if (raw.net !== undefined && !isValidEnumValue<SyncNetKind>(raw.net, NET_KIND_SET)) return null;

  const base: Omit<SyncTraceBaseEvent, 'ev'> = {
    v: 1,
    ts: raw.ts,
    ...(raw.ns !== undefined ? { ns: raw.ns } : {}),
    ...(raw.stream !== undefined ? { stream: raw.stream } : {}),
    ...(raw.net !== undefined ? { net: raw.net as SyncNetKind } : {}),
  };

  switch (raw.ev) {
    case 'pull_start': {
      if (!isValidEnumValue<SyncPullTrigger>(raw.trig, TRIGGER_SET)) return null;
      if (!isOptionalNonNegativeNumber(raw.sf_waiters)) return null;
      return {
        ...base,
        ev: 'pull_start',
        trig: raw.trig,
        ...(raw.from !== undefined ? { from: raw.from } : {}),
        ...(raw.gen !== undefined ? { gen: raw.gen } : {}),
        ...(raw.sf_waiters !== undefined ? { sf_waiters: raw.sf_waiters } : {}),
      };
    }
    case 'pull_ok': {
      if (!isValidEnumValue<SyncPullTrigger>(raw.trig, TRIGGER_SET)) return null;
      if (!isValidEnumValue<SyncTransport>(raw.transport, TRANSPORT_SET)) return null;
      if (
        !isNonNegativeNumber(raw.rx) ||
        !isNonNegativeNumber(raw.useful) ||
        !isNonNegativeNumber(raw.dup) ||
        !isNonNegativeNumber(raw.dur_ms) ||
        typeof raw.vv_adv !== 'boolean'
      ) {
        return null;
      }
      return {
        ...base,
        ev: 'pull_ok',
        trig: raw.trig,
        ...(raw.from !== undefined ? { from: raw.from } : {}),
        ...(raw.to !== undefined ? { to: raw.to } : {}),
        rx: raw.rx,
        useful: raw.useful,
        dup: raw.dup,
        vv_adv: raw.vv_adv,
        dur_ms: raw.dur_ms,
        transport: raw.transport,
      };
    }
    case 'pull_abort': {
      if (!isValidEnumValue<SyncPullTrigger>(raw.trig, TRIGGER_SET)) return null;
      if (!isValidEnumValue<SyncErrorCode>(raw.reason, ERROR_CODE_SET)) return null;
      if (
        !isNonNegativeNumber(raw.rx) ||
        !isNonNegativeNumber(raw.attempt) ||
        typeof raw.committed !== 'boolean' ||
        !isOptionalNonNegativeNumber(raw.http_status) ||
        !isOptionalNonNegativeNumber(raw.backoff_ms) ||
        !isOptionalNonNegativeNumber(raw.retry_after_ms)
      ) {
        return null;
      }
      return {
        ...base,
        ev: 'pull_abort',
        trig: raw.trig,
        ...(raw.from !== undefined ? { from: raw.from } : {}),
        rx: raw.rx,
        committed: raw.committed,
        reason: raw.reason,
        attempt: raw.attempt,
        ...(raw.http_status !== undefined ? { http_status: raw.http_status } : {}),
        ...(raw.backoff_ms !== undefined ? { backoff_ms: raw.backoff_ms } : {}),
        ...(raw.retry_after_ms !== undefined ? { retry_after_ms: raw.retry_after_ms } : {}),
      };
    }
    case 'push_ok':
    case 'push_fail': {
      if (
        !isNonNegativeNumber(raw.tx) ||
        !isNonNegativeNumber(raw.items) ||
        !isNonNegativeNumber(raw.dur_ms) ||
        !isOptionalNonNegativeNumber(raw.http_status) ||
        !isOptionalNonNegativeNumber(raw.attempt) ||
        !isOptionalNonNegativeNumber(raw.backoff_ms)
      ) {
        return null;
      }
      if (
        raw.reason !== undefined &&
        !isValidEnumValue<SyncErrorCode>(raw.reason, ERROR_CODE_SET)
      ) {
        return null;
      }
      return {
        ...base,
        ev: raw.ev,
        tx: raw.tx,
        items: raw.items,
        dur_ms: raw.dur_ms,
        ...(raw.reason !== undefined ? { reason: raw.reason as SyncErrorCode } : {}),
        ...(raw.http_status !== undefined ? { http_status: raw.http_status } : {}),
        ...(raw.attempt !== undefined ? { attempt: raw.attempt } : {}),
        ...(raw.backoff_ms !== undefined ? { backoff_ms: raw.backoff_ms } : {}),
      };
    }
    case 'live_state': {
      if (!isValidEnumValue<SyncLiveMode>(raw.to_mode, LIVE_MODE_SET)) return null;
      if (
        raw.from_mode !== undefined &&
        !isValidEnumValue<SyncLiveMode>(raw.from_mode, LIVE_MODE_SET)
      ) {
        return null;
      }
      if (typeof raw.reason !== 'string') return null;
      return {
        ...base,
        ev: 'live_state',
        ...(raw.from_mode !== undefined ? { from_mode: raw.from_mode as SyncLiveMode } : {}),
        to_mode: raw.to_mode,
        reason: raw.reason,
      };
    }
    case 'live_summary': {
      if (
        !isNonNegativeNumber(raw.window_ms) ||
        !isNonNegativeNumber(raw.frames) ||
        !isNonNegativeNumber(raw.rx) ||
        !isNonNegativeNumber(raw.useful) ||
        !isNonNegativeNumber(raw.dup)
      ) {
        return null;
      }
      return {
        ...base,
        ev: 'live_summary',
        window_ms: raw.window_ms,
        frames: raw.frames,
        rx: raw.rx,
        useful: raw.useful,
        dup: raw.dup,
      };
    }
    case 'guard_triggered': {
      if (!isValidEnumValue<SyncGuardKind>(raw.kind, GUARD_KIND_SET)) return null;
      if (!isOptionalNonNegativeNumber(raw.drop_bytes)) return null;
      return {
        ...base,
        ev: 'guard_triggered',
        kind: raw.kind,
        ...(raw.drop_bytes !== undefined ? { drop_bytes: raw.drop_bytes } : {}),
      };
    }
    case 'lifecycle': {
      if (!isValidEnumValue<SyncLifecycleKind>(raw.kind, LIFECYCLE_KIND_SET)) return null;
      if (!isOptionalNonNegativeNumber(raw.count)) return null;
      return {
        ...base,
        ev: 'lifecycle',
        kind: raw.kind,
        ...(raw.count !== undefined ? { count: raw.count } : {}),
      };
    }
    default:
      return null;
  }
}

const LIVE_MODE_RANK: Record<SyncLiveMode, number> = {
  stopped: 0,
  long_poll: 1,
  sse: 2,
  ws: 3,
};

function isLiveStateDowngrade(fromMode: SyncLiveMode | undefined, toMode: SyncLiveMode): boolean {
  if (fromMode !== undefined) {
    return LIVE_MODE_RANK[toMode] < LIVE_MODE_RANK[fromMode];
  }
  return toMode === 'stopped';
}

function isLiveStateReconnect(fromMode: SyncLiveMode | undefined, toMode: SyncLiveMode): boolean {
  if (fromMode === undefined) return false;
  return LIVE_MODE_RANK[toMode] > LIVE_MODE_RANK[fromMode];
}

function formatCursor(value: unknown): string {
  if (value === undefined || value === null) return '-';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

interface TimelineBufferEntry {
  notable: boolean;
  entry: CausalTimelineEntry;
}

interface CausalMetricsState {
  ns?: string;
  totalRxBytes: number;
  usefulBytes: number;
  dupBytes: number;
  abortedRxBytes: number;
  totalTxBytes: number;
  pullStartCount: number;
  pullOkCount: number;
  pullAbortCount: number;
  vvAdvFalseCount: number;
  consecutiveVvAdvFalse: number;
  maxConsecutiveVvAdvFalse: number;
  vvAdvFalseRxBytes: number;
  vvAdvFalseDupBytes: number;
  pushOkCount: number;
  pushFailCount: number;
  pushItems: number;
  liveStateTransitions: number;
  liveStateDowngrades: number;
  liveStateReconnects: number;
  guardCounts: Record<string, number>;
  guardDropBytes: number;
  errorCounts: Record<string, number>;
  lifecycleCounts: Record<string, number>;
  bodyIdleAbortCount: number;
  bodyIdleUncommittedRxBytes: number;
  bodyIdleRetryCycles: number;
  http410AbortCount: number;
  snapshotFallbackCount: number;
  snapshotFallbackCycles: number;
  snapshot410CooldownCount: number;
  awaitingSnapshotFallback: boolean;
  lastPullAbortReason: SyncErrorCode | null;
  lastPullAbortFromKey: string | null;
  pendingPullStart: { ts: number; trig: SyncPullTrigger; fromKey: string } | null;
  timeline: TimelineBufferEntry[];
  timelineTruncated: boolean;
}

function createCausalMetricsState(): CausalMetricsState {
  return {
    totalRxBytes: 0,
    usefulBytes: 0,
    dupBytes: 0,
    abortedRxBytes: 0,
    totalTxBytes: 0,
    pullStartCount: 0,
    pullOkCount: 0,
    pullAbortCount: 0,
    vvAdvFalseCount: 0,
    consecutiveVvAdvFalse: 0,
    maxConsecutiveVvAdvFalse: 0,
    vvAdvFalseRxBytes: 0,
    vvAdvFalseDupBytes: 0,
    pushOkCount: 0,
    pushFailCount: 0,
    pushItems: 0,
    liveStateTransitions: 0,
    liveStateDowngrades: 0,
    liveStateReconnects: 0,
    guardCounts: {},
    guardDropBytes: 0,
    errorCounts: {},
    lifecycleCounts: {},
    bodyIdleAbortCount: 0,
    bodyIdleUncommittedRxBytes: 0,
    bodyIdleRetryCycles: 0,
    http410AbortCount: 0,
    snapshotFallbackCount: 0,
    snapshotFallbackCycles: 0,
    snapshot410CooldownCount: 0,
    awaitingSnapshotFallback: false,
    lastPullAbortReason: null,
    lastPullAbortFromKey: null,
    pendingPullStart: null,
    timeline: [],
    timelineTruncated: false,
  };
}

function incrementRecord(record: Record<string, number>, key: string, delta = 1): void {
  record[key] = (record[key] ?? 0) + delta;
}

function pushTimelineEntry(
  state: CausalMetricsState,
  entry: CausalTimelineEntry,
  notable: boolean,
  maxEntries: number
): void {
  if (maxEntries <= 0) {
    state.timelineTruncated = true;
    return;
  }
  if (state.timeline.length < maxEntries) {
    state.timeline.push({ notable, entry });
    return;
  }
  state.timelineTruncated = true;
  if (!notable) return;
  const routineIndex = state.timeline.findIndex((item) => !item.notable);
  if (routineIndex !== -1) {
    state.timeline.splice(routineIndex, 1);
  } else {
    state.timeline.shift();
  }
  state.timeline.push({ notable, entry });
}

function recordEventInState(
  state: CausalMetricsState,
  event: SyncTraceEvent,
  maxTimelineEntries: number
): void {
  if (event.ns && !state.ns) {
    state.ns = event.ns;
  }

  switch (event.ev) {
    case 'pull_start': {
      state.pullStartCount += 1;
      const fromKey = formatCursor(event.from);
      let cause: string | undefined;
      let notable = false;
      if (event.trig === 'retry' && state.lastPullAbortReason) {
        cause = `retry after ${state.lastPullAbortReason}`;
        notable = true;
        if (
          state.lastPullAbortReason === 'body_idle_timeout' &&
          state.lastPullAbortFromKey === fromKey
        ) {
          state.bodyIdleRetryCycles += 1;
          cause = `retry after body_idle_timeout from same cursor ${fromKey}`;
        }
      } else if (event.trig === 'snapshot_fallback') {
        state.snapshotFallbackCount += 1;
        notable = true;
        if (state.awaitingSnapshotFallback) {
          state.snapshotFallbackCycles += 1;
          state.awaitingSnapshotFallback = false;
          cause = 'snapshot_fallback triggered by http_410';
        }
      }
      state.pendingPullStart = { ts: event.ts, trig: event.trig, fromKey };
      const waitersText = event.sf_waiters !== undefined ? `, sf_waiters=${event.sf_waiters}` : '';
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: event.trig,
          detail: `from=${fromKey}, gen=${formatCursor(event.gen)}${waitersText}`,
          ...(cause ? { cause } : {}),
          ...(event.net ? { net: event.net } : {}),
        },
        notable,
        maxTimelineEntries
      );
      break;
    }
    case 'pull_ok': {
      state.pullOkCount += 1;
      state.totalRxBytes += event.rx;
      state.usefulBytes += event.useful;
      state.dupBytes += event.dup;
      const hadPendingAbort = state.lastPullAbortReason !== null;
      state.pendingPullStart = null;
      state.lastPullAbortReason = null;
      state.lastPullAbortFromKey = null;

      let cause: string | undefined;
      let notable = hadPendingAbort || event.trig === 'snapshot_fallback';
      if (!event.vv_adv) {
        state.vvAdvFalseCount += 1;
        state.consecutiveVvAdvFalse += 1;
        if (state.consecutiveVvAdvFalse > state.maxConsecutiveVvAdvFalse) {
          state.maxConsecutiveVvAdvFalse = state.consecutiveVvAdvFalse;
        }
        state.vvAdvFalseRxBytes += event.rx;
        state.vvAdvFalseDupBytes += event.dup;
        notable = true;
        cause = `vv_adv=false (no version progress; streak=${state.consecutiveVvAdvFalse})`;
      } else {
        state.consecutiveVvAdvFalse = 0;
        if (event.trig === 'snapshot_fallback') {
          cause = 'snapshot_fallback pull completed';
        }
      }
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: `${event.trig}/${event.transport}`,
          detail: `from=${formatCursor(event.from)} -> to=${formatCursor(event.to)}, rx=${event.rx}B, useful=${event.useful}B, dup=${event.dup}B, vv_adv=${String(event.vv_adv)}`,
          ...(cause ? { cause } : {}),
          rx: event.rx,
          useful: event.useful,
          dup: event.dup,
          dur_ms: event.dur_ms,
          ...(event.net ? { net: event.net } : {}),
        },
        notable,
        maxTimelineEntries
      );
      break;
    }
    case 'pull_abort': {
      state.pullAbortCount += 1;
      state.totalRxBytes += event.rx;
      state.abortedRxBytes += event.rx;
      incrementRecord(state.errorCounts, event.reason);
      const fromKey = formatCursor(event.from);
      const durMs =
        state.pendingPullStart && event.ts >= state.pendingPullStart.ts
          ? event.ts - state.pendingPullStart.ts
          : undefined;
      state.pendingPullStart = null;
      state.lastPullAbortReason = event.reason;
      state.lastPullAbortFromKey = fromKey;

      let cause = `pull aborted with ${event.reason}`;
      if (event.reason === 'body_idle_timeout') {
        state.bodyIdleAbortCount += 1;
        if (!event.committed) {
          state.bodyIdleUncommittedRxBytes += event.rx;
          cause = `mid-stream body_idle_timeout discarded ${event.rx}B uncommitted rx`;
        }
      } else if (event.reason === 'http_410' || event.http_status === 410) {
        state.http410AbortCount += 1;
        state.awaitingSnapshotFallback = true;
        cause = 'http_410 cursor expired; requires snapshot_fallback';
      }
      const backoffText = event.backoff_ms !== undefined ? `, backoff=${event.backoff_ms}ms` : '';
      const statusText = event.http_status !== undefined ? `, status=${event.http_status}` : '';
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: event.trig,
          detail: `from=${fromKey}, rx=${event.rx}B, committed=${String(event.committed)}, attempt=${event.attempt}${statusText}${backoffText}`,
          cause,
          rx: event.rx,
          reason: event.reason,
          ...(durMs !== undefined ? { dur_ms: durMs } : {}),
          ...(event.net ? { net: event.net } : {}),
        },
        true,
        maxTimelineEntries
      );
      break;
    }
    case 'push_ok': {
      state.pushOkCount += 1;
      state.totalTxBytes += event.tx;
      state.pushItems += event.items;
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: 'push_ok',
          detail: `tx=${event.tx}B, items=${event.items}, dur=${event.dur_ms}ms`,
          tx: event.tx,
          dur_ms: event.dur_ms,
          ...(event.net ? { net: event.net } : {}),
        },
        false,
        maxTimelineEntries
      );
      break;
    }
    case 'push_fail': {
      state.pushFailCount += 1;
      state.totalTxBytes += event.tx;
      state.pushItems += event.items;
      const reason = event.reason ?? 'unknown';
      incrementRecord(state.errorCounts, reason);
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: 'push_fail',
          detail: `tx=${event.tx}B, items=${event.items}, reason=${reason}, attempt=${event.attempt ?? '-'}`,
          cause: `push failed: ${reason}`,
          tx: event.tx,
          dur_ms: event.dur_ms,
          reason,
          ...(event.net ? { net: event.net } : {}),
        },
        true,
        maxTimelineEntries
      );
      break;
    }
    case 'live_state': {
      state.liveStateTransitions += 1;
      const downgrade = isLiveStateDowngrade(event.from_mode, event.to_mode);
      const reconnect = isLiveStateReconnect(event.from_mode, event.to_mode);
      if (downgrade) state.liveStateDowngrades += 1;
      if (reconnect) state.liveStateReconnects += 1;
      const transition = `${event.from_mode ?? '?'} -> ${event.to_mode}`;
      const tag = downgrade ? 'downgrade' : reconnect ? 'reconnect' : 'transition';
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: transition,
          detail: `${tag}: reason=${event.reason}`,
          cause: `${transition} (${event.reason})`,
          ...(event.net ? { net: event.net } : {}),
        },
        true,
        maxTimelineEntries
      );
      break;
    }
    case 'live_summary': {
      state.totalRxBytes += event.rx;
      state.usefulBytes += event.useful;
      state.dupBytes += event.dup;
      const notable = event.dup > event.useful && event.dup > 0;
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: 'live_summary',
          detail: `window=${event.window_ms}ms, frames=${event.frames}, rx=${event.rx}B, useful=${event.useful}B, dup=${event.dup}B`,
          rx: event.rx,
          useful: event.useful,
          dup: event.dup,
          ...(event.net ? { net: event.net } : {}),
        },
        notable,
        maxTimelineEntries
      );
      break;
    }
    case 'guard_triggered': {
      incrementRecord(state.guardCounts, event.kind);
      state.guardDropBytes += event.drop_bytes ?? 0;
      if (event.kind === 'snapshot_410_cooldown') {
        state.snapshot410CooldownCount += 1;
      }
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: event.kind,
          detail:
            event.drop_bytes !== undefined ? `drop_bytes=${event.drop_bytes}B` : 'guard active',
          cause: `guard ${event.kind} triggered`,
          ...(event.net ? { net: event.net } : {}),
        },
        true,
        maxTimelineEntries
      );
      break;
    }
    case 'lifecycle': {
      const increment = event.count ?? 1;
      incrementRecord(state.lifecycleCounts, event.kind, increment);
      const notable =
        event.kind === 'network_switch' ||
        event.kind === 'log_dropped' ||
        event.kind === 'daily_cap_reached' ||
        event.kind === 'engine_suspend' ||
        event.kind === 'engine_resume';
      pushTimelineEntry(
        state,
        {
          ts: event.ts,
          ev: event.ev,
          kind: event.kind,
          detail: event.count !== undefined ? `count=${event.count}` : event.kind,
          ...(event.net ? { net: event.net } : {}),
        },
        notable,
        maxTimelineEntries
      );
      break;
    }
  }
}

function buildDiagnosesForState(
  state: CausalMetricsState,
  streamId: string | null
): SyncLogDiagnosis[] {
  const diagnoses: SyncLogDiagnosis[] = [];

  if (
    state.bodyIdleAbortCount > 0 &&
    (state.bodyIdleUncommittedRxBytes > 0 ||
      state.bodyIdleAbortCount >= 2 ||
      state.bodyIdleRetryCycles > 0)
  ) {
    diagnoses.push({
      code: 'body_idle_timeout_retry_loss',
      severity:
        state.bodyIdleAbortCount >= 2 || state.bodyIdleUncommittedRxBytes > 0 ? 'high' : 'medium',
      stream_id: streamId,
      summary: `body_idle_timeout aborted pull mid-stream ${state.bodyIdleAbortCount}x (${state.bodyIdleUncommittedRxBytes} B uncommitted rx discarded, ${state.bodyIdleRetryCycles} retry cycle(s))`,
      evidence: {
        aborts: state.bodyIdleAbortCount,
        uncommitted_rx_bytes: state.bodyIdleUncommittedRxBytes,
        retry_cycles: state.bodyIdleRetryCycles,
      },
    });
  }

  if (
    state.http410AbortCount > 0 &&
    (state.snapshotFallbackCount > 0 ||
      state.http410AbortCount >= 2 ||
      state.snapshot410CooldownCount > 0)
  ) {
    diagnoses.push({
      code: 'http_410_snapshot_fallback_loop',
      severity:
        state.snapshotFallbackCycles >= 2 ||
        state.http410AbortCount >= 2 ||
        state.snapshot410CooldownCount > 0
          ? 'high'
          : 'medium',
      stream_id: streamId,
      summary: `http_410 triggered snapshot_fallback (${state.http410AbortCount}x http_410 abort, ${state.snapshotFallbackCount}x snapshot_fallback, ${state.snapshot410CooldownCount}x snapshot_410_cooldown)`,
      evidence: {
        http_410_aborts: state.http410AbortCount,
        snapshot_fallbacks: state.snapshotFallbackCount,
        fallback_cycles: state.snapshotFallbackCycles,
        snapshot_410_cooldowns: state.snapshot410CooldownCount,
      },
    });
  }

  if (
    state.vvAdvFalseCount >= 2 ||
    (state.vvAdvFalseCount >= 1 && state.vvAdvFalseDupBytes > 0 && state.usefulBytes === 0)
  ) {
    diagnoses.push({
      code: 'vv_adv_false_pull_loop',
      severity:
        state.vvAdvFalseCount >= 3 || state.maxConsecutiveVvAdvFalse >= 2 ? 'high' : 'medium',
      stream_id: streamId,
      summary: `Repeated pull_ok without version progress (vv_adv=false ${state.vvAdvFalseCount}x, max streak ${state.maxConsecutiveVvAdvFalse}, ${state.vvAdvFalseRxBytes} B rx / ${state.vvAdvFalseDupBytes} B dup)`,
      evidence: {
        vv_adv_false_count: state.vvAdvFalseCount,
        max_consecutive: state.maxConsecutiveVvAdvFalse,
        rx_bytes: state.vvAdvFalseRxBytes,
        dup_bytes: state.vvAdvFalseDupBytes,
      },
    });
  }

  if (
    state.liveStateDowngrades >= 2 ||
    state.liveStateTransitions >= 3 ||
    (state.liveStateDowngrades >= 1 && state.liveStateReconnects >= 1)
  ) {
    diagnoses.push({
      code: 'live_state_reconnect_churn',
      severity:
        state.liveStateDowngrades >= 2 || state.liveStateTransitions >= 4 ? 'high' : 'medium',
      stream_id: streamId,
      summary: `Frequent live_state disconnect/restart churn (${state.liveStateTransitions} transitions, ${state.liveStateDowngrades} downgrade(s), ${state.liveStateReconnects} reconnect(s))`,
      evidence: {
        transitions: state.liveStateTransitions,
        downgrades: state.liveStateDowngrades,
        reconnects: state.liveStateReconnects,
      },
    });
  }

  const guardEntries = Object.entries(state.guardCounts);
  if (guardEntries.length > 0) {
    const totalGuards = guardEntries.reduce((sum, [, count]) => sum + count, 0);
    const guardList = guardEntries.map(([kind, count]) => `${kind}=${count}`).join(', ');
    diagnoses.push({
      code: 'guard_triggered',
      severity:
        (state.guardCounts.auth_circuit_open ?? 0) > 0 ||
        (state.guardCounts.retry_budget_byte ?? 0) > 0 ||
        (state.guardCounts.retry_budget_req ?? 0) > 0
          ? 'high'
          : 'medium',
      stream_id: streamId,
      summary: `Guardrail(s) triggered ${totalGuards}x (${guardList}, ${state.guardDropBytes} B dropped)`,
      evidence: {
        total: totalGuards,
        drop_bytes: state.guardDropBytes,
        guards: { ...state.guardCounts },
      },
    });
  }

  const authErrors =
    (state.errorCounts.http_401 ?? 0) +
    (state.errorCounts.http_403 ?? 0) +
    (state.errorCounts.auth_same_token_circuit ?? 0);
  if (authErrors > 0) {
    diagnoses.push({
      code: 'auth_failure',
      severity: 'high',
      stream_id: streamId,
      summary: `Authentication/authorization failures observed (${authErrors}x across http_401/http_403/auth_same_token_circuit)`,
      evidence: { count: authErrors },
    });
  }

  const rateLimited = state.errorCounts.http_429 ?? 0;
  if (rateLimited > 0) {
    diagnoses.push({
      code: 'rate_limited',
      severity: rateLimited >= 2 ? 'high' : 'medium',
      stream_id: streamId,
      summary: `Remote rate limiting (http_429) observed ${rateLimited}x`,
      evidence: { count: rateLimited },
    });
  }

  const cryptoErrors =
    (state.errorCounts.decrypt_failed ?? 0) +
    (state.errorCounts.bad_signature ?? 0) +
    (state.errorCounts.unadmitted_writer ?? 0) +
    (state.errorCounts.missing_key ?? 0) +
    (state.errorCounts.no_provider ?? 0);
  if (cryptoErrors > 0) {
    diagnoses.push({
      code: 'crypto_open_failure',
      severity: 'high',
      stream_id: streamId,
      summary: `Encrypted content open failure (${cryptoErrors}x)`,
      evidence: { count: cryptoErrors },
    });
  }

  const droppedLogs = state.lifecycleCounts.log_dropped ?? 0;
  const dailyCapReached = state.lifecycleCounts.daily_cap_reached ?? 0;
  if (droppedLogs > 0 || dailyCapReached > 0) {
    diagnoses.push({
      code: 'log_dropped',
      severity: 'info',
      stream_id: streamId,
      summary: `Trace log completeness warning (log_dropped=${droppedLogs}, daily_cap_reached=${dailyCapReached})`,
      evidence: { log_dropped: droppedLogs, daily_cap_reached: dailyCapReached },
    });
  }

  return diagnoses;
}

function computeAmplificationRatio(totalRxBytes: number, usefulBytes: number): number {
  return Number((totalRxBytes / Math.max(usefulBytes, 1)).toFixed(4));
}

function toStreamSummary(streamId: string, state: CausalMetricsState): StreamSyncSummary {
  const wastedBytes = Math.max(0, state.totalRxBytes - state.usefulBytes);
  return {
    stream_id: streamId,
    ...(state.ns ? { ns: state.ns } : {}),
    total_rx_bytes: state.totalRxBytes,
    useful_bytes: state.usefulBytes,
    dup_bytes: state.dupBytes,
    aborted_rx_bytes: state.abortedRxBytes,
    wasted_bytes: wastedBytes,
    amplification_ratio: computeAmplificationRatio(state.totalRxBytes, state.usefulBytes),
    total_tx_bytes: state.totalTxBytes,
    pull_start_count: state.pullStartCount,
    pull_ok_count: state.pullOkCount,
    pull_abort_count: state.pullAbortCount,
    vv_adv_false_count: state.vvAdvFalseCount,
    push_ok_count: state.pushOkCount,
    push_fail_count: state.pushFailCount,
    live_state_transitions: state.liveStateTransitions,
    live_state_downgrades: state.liveStateDowngrades,
    guard_triggered: { ...state.guardCounts },
    error_code_distribution: { ...state.errorCounts },
    diagnoses: buildDiagnosesForState(state, streamId),
    timeline: state.timeline.map((item) => item.entry),
    timeline_truncated: state.timelineTruncated,
  };
}

function createDecompressedLineSource(
  filePath: string,
  zstdDecompressFallback?: (filePath: string) => Readable
): { stream: Readable; cleanup: () => void } {
  const isZst = filePath.toLowerCase().endsWith('.zst');
  if (!isZst) {
    const fileStream = fs.createReadStream(filePath, { encoding: 'utf8' });
    return {
      stream: fileStream,
      cleanup: () => {
        if (!fileStream.destroyed) fileStream.destroy();
      },
    };
  }

  const createZstdDecompress = (zlib as { createZstdDecompress?: () => NodeJS.ReadWriteStream })
    .createZstdDecompress;
  if (typeof createZstdDecompress === 'function') {
    const fileStream = fs.createReadStream(filePath);
    const zstdStream = createZstdDecompress();
    const out = new PassThrough();
    fileStream.on('error', (err) => {
      out.destroy(err);
    });
    zstdStream.on('error', (err: Error) => {
      out.destroy(err);
    });
    fileStream.pipe(zstdStream).pipe(out);
    return {
      stream: out,
      cleanup: () => {
        if (!fileStream.destroyed) fileStream.destroy();
        if (!out.destroyed) out.destroy();
      },
    };
  }

  if (zstdDecompressFallback) {
    const fallbackStream = zstdDecompressFallback(filePath);
    return {
      stream: fallbackStream,
      cleanup: () => {
        if (!fallbackStream.destroyed) fallbackStream.destroy();
      },
    };
  }

  throw new Error(
    `Cannot decompress ${filePath}: Node zlib.createZstdDecompress is unavailable and no zstd fallback was provided.`
  );
}

/**
 * Streams `.jsonl` / `.jsonl.zst` sync trace files line-by-line with bounded memory.
 */
export async function analyzeSyncLogFiles(
  filePaths: readonly string[],
  options: AnalyzeSyncLogOptions = {}
): Promise<SyncLogReport> {
  if (filePaths.length === 0) {
    throw new Error('At least one sync log file path is required.');
  }

  const top = options.top ?? 10;
  if (!Number.isInteger(top) || top <= 0) {
    throw new Error(`Invalid --top value: ${String(options.top)}. Expected a positive integer.`);
  }

  const filterStream = options.stream?.trim() ? options.stream.trim() : null;
  const maxTimelinePerStream = options.maxTimelinePerStream ?? (filterStream ? 500 : 64);

  const globalState = createCausalMetricsState();
  const streamlessState = createCausalMetricsState();
  const streams = new Map<string, CausalMetricsState>();

  let totalLines = 0;
  let parsedEvents = 0;
  let skippedLines = 0;
  let startTs: number | null = null;
  let endTs: number | null = null;

  for (const filePath of filePaths) {
    const { stream, cleanup } = createDecompressedLineSource(
      filePath,
      options.zstdDecompressFallback
    );
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (line.trim() === '') continue;
        totalLines += 1;
        const parsed = parseSyncTraceLine(line);
        if (!parsed) {
          skippedLines += 1;
          continue;
        }
        if (filterStream !== null && parsed.stream !== filterStream) {
          continue;
        }
        parsedEvents += 1;
        if (startTs === null || parsed.ts < startTs) startTs = parsed.ts;
        if (endTs === null || parsed.ts > endTs) endTs = parsed.ts;

        recordEventInState(globalState, parsed, 0);

        if (parsed.stream) {
          let streamState = streams.get(parsed.stream);
          if (!streamState) {
            streamState = createCausalMetricsState();
            streams.set(parsed.stream, streamState);
          }
          recordEventInState(streamState, parsed, maxTimelinePerStream);
        } else {
          recordEventInState(streamlessState, parsed, maxTimelinePerStream);
        }
      }
    } finally {
      rl.close();
      cleanup();
    }
  }

  const rankedStreams = Array.from(streams.entries())
    .map(([streamId, state]) => toStreamSummary(streamId, state))
    .sort(
      (a, b) =>
        b.wasted_bytes - a.wasted_bytes ||
        b.amplification_ratio - a.amplification_ratio ||
        b.total_rx_bytes - a.total_rx_bytes ||
        b.pull_abort_count + b.pull_ok_count - (a.pull_abort_count + a.pull_ok_count) ||
        a.stream_id.localeCompare(b.stream_id)
    )
    .slice(0, top);

  return {
    version: 1,
    files_analyzed: filePaths.map((filePath) => path.resolve(filePath)),
    filter_stream: filterStream,
    total_lines: totalLines,
    parsed_events: parsedEvents,
    skipped_lines: skippedLines,
    time_range: {
      start_ts: startTs,
      end_ts: endTs,
      duration_ms: startTs !== null && endTs !== null ? Math.max(0, endTs - startTs) : 0,
    },
    stream_count: streams.size,
    total_rx_bytes: globalState.totalRxBytes,
    useful_bytes: globalState.usefulBytes,
    dup_bytes: globalState.dupBytes,
    aborted_rx_bytes: globalState.abortedRxBytes,
    amplification_ratio: computeAmplificationRatio(
      globalState.totalRxBytes,
      globalState.usefulBytes
    ),
    total_tx_bytes: globalState.totalTxBytes,
    pull_counts: {
      start: globalState.pullStartCount,
      ok: globalState.pullOkCount,
      abort: globalState.pullAbortCount,
      vv_adv_false: globalState.vvAdvFalseCount,
    },
    push_counts: {
      ok: globalState.pushOkCount,
      fail: globalState.pushFailCount,
      items: globalState.pushItems,
    },
    guard_triggered: { ...globalState.guardCounts },
    guard_drop_bytes: globalState.guardDropBytes,
    error_code_distribution: { ...globalState.errorCounts },
    live_state_transitions: globalState.liveStateTransitions,
    live_state_downgrades: globalState.liveStateDowngrades,
    lifecycle_counts: { ...globalState.lifecycleCounts },
    top_streams: rankedStreams,
    global_diagnoses: buildDiagnosesForState(streamlessState, null),
    global_timeline: streamlessState.timeline.map((item) => item.entry),
    global_timeline_truncated: streamlessState.timelineTruncated,
  };
}

async function hasZstdHeader(filePath: string): Promise<boolean> {
  const handle = await fsPromises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(ZSTD_MAGIC.length);
    const { bytesRead } = await handle.read(buffer, 0, ZSTD_MAGIC.length, 0);
    return bytesRead === ZSTD_MAGIC.length && buffer.equals(ZSTD_MAGIC);
  } finally {
    await handle.close();
  }
}

/**
 * Exports a sync log (compressing `.jsonl` via zstd or verifying/copying `.jsonl.zst`) atomically.
 */
export async function exportSyncLogToZstd(
  options: ExportSyncLogOptions
): Promise<ExportSyncLogResult> {
  const destTrimmed = options.dest.trim();
  if (!destTrimmed) {
    throw new Error('Export destination path must not be empty.');
  }
  const destPath = path.resolve(destTrimmed);

  try {
    const existing = await fsPromises.stat(destPath);
    if (existing.isDirectory()) {
      throw new Error(`Export destination is a directory: ${destPath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  const resolved = await resolveSyncLogInputFiles({
    syncLogsDir: options.syncLogsDir,
    date: options.date,
    file: options.file,
    now: options.now,
  });

  const rawCandidate = resolved.files.find(
    (candidate) => !candidate.toLowerCase().endsWith('.zst')
  );
  const sourcePath = rawCandidate ?? resolved.files[0];
  if (!sourcePath) {
    throw new Error('No source sync log file available to export.');
  }
  const sourceCompressed = sourcePath.toLowerCase().endsWith('.zst');

  if (sourceCompressed && !(await hasZstdHeader(sourcePath))) {
    throw new Error(`Source file is not a valid zstd stream: ${sourcePath}`);
  }

  const destDir = path.dirname(destPath);
  await fsPromises.mkdir(destDir, { recursive: true });
  const tempPath = path.join(
    destDir,
    `.${path.basename(destPath)}.${process.pid}.${Date.now()}.tmp`
  );

  try {
    if (sourceCompressed) {
      await pipeline(fs.createReadStream(sourcePath), fs.createWriteStream(tempPath));
    } else {
      const createZstdCompress = (zlib as { createZstdCompress?: () => NodeJS.ReadWriteStream })
        .createZstdCompress;
      if (typeof createZstdCompress === 'function') {
        await pipeline(
          fs.createReadStream(sourcePath),
          createZstdCompress(),
          fs.createWriteStream(tempPath)
        );
      } else if (options.zstdCompressFallback) {
        await options.zstdCompressFallback(fs.createReadStream(sourcePath), tempPath);
      } else {
        throw new Error(
          'Cannot export .jsonl.zst: Node zlib.createZstdCompress is unavailable and no zstd fallback was provided.'
        );
      }
    }
    await fsPromises.rename(tempPath, destPath);
    const stat = await fsPromises.stat(destPath);
    return {
      sourcePath,
      destPath,
      sourceCompressed,
      bytesWritten: stat.size,
    };
  } catch (error) {
    await fsPromises.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function formatRecordCounts(record: Record<string, number>): string {
  const entries = Object.entries(record).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (entries.length === 0) return 'none';
  return entries.map(([key, count]) => `${key}=${count}`).join(', ');
}

function renderAsciiTable(headers: readonly string[], rows: readonly string[][]): string {
  const widths = headers.map((header, columnIndex) =>
    Math.max(header.length, ...rows.map((row) => (row[columnIndex] ?? '').length))
  );
  const formatRow = (cells: readonly string[]) =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? 0)).join('  ');
  const separator = widths.map((width) => '-'.repeat(width)).join('  ');
  return [formatRow(headers), separator, ...rows.map(formatRow)].join('\n');
}

function formatIsoTime(ts: number): string {
  return new Date(ts).toISOString();
}

/**
 * Formats a `SyncLogReport` into a concise human-readable diagnostic report.
 */
export function formatSyncLogReport(report: SyncLogReport): string {
  const lines: string[] = [];
  lines.push('Sync Trace Analysis (sync_trace_v1)');
  lines.push(`Files: ${report.files_analyzed.join(', ')}`);
  if (report.filter_stream) {
    lines.push(`Stream filter: ${report.filter_stream}`);
  }
  if (report.time_range.start_ts !== null && report.time_range.end_ts !== null) {
    lines.push(
      `Window: ${formatIsoTime(report.time_range.start_ts)} .. ${formatIsoTime(report.time_range.end_ts)} (${report.time_range.duration_ms} ms)`
    );
  }
  lines.push(
    `Events: ${report.parsed_events} parsed / ${report.total_lines} lines (skipped ${report.skipped_lines}), streams=${report.stream_count}`
  );
  lines.push('');
  lines.push('Global Overview:');
  lines.push(
    `  RX: total=${formatBytes(report.total_rx_bytes)} (${report.total_rx_bytes} B), useful=${formatBytes(report.useful_bytes)}, dup=${formatBytes(report.dup_bytes)}, aborted=${formatBytes(report.aborted_rx_bytes)}, amplification=${report.amplification_ratio.toFixed(2)}x`
  );
  lines.push(
    `  TX: total=${formatBytes(report.total_tx_bytes)} (${report.total_tx_bytes} B), push_ok=${report.push_counts.ok}, push_fail=${report.push_counts.fail}, items=${report.push_counts.items}`
  );
  lines.push(
    `  Pulls: start=${report.pull_counts.start}, ok=${report.pull_counts.ok}, abort=${report.pull_counts.abort}, vv_adv_false=${report.pull_counts.vv_adv_false}`
  );
  lines.push(
    `  Live state: transitions=${report.live_state_transitions}, downgrades=${report.live_state_downgrades}`
  );
  lines.push(
    `  Guards: ${formatRecordCounts(report.guard_triggered)}${report.guard_drop_bytes > 0 ? ` (drop_bytes=${report.guard_drop_bytes} B)` : ''}`
  );
  lines.push(`  Error codes: ${formatRecordCounts(report.error_code_distribution)}`);
  lines.push(`  Lifecycle: ${formatRecordCounts(report.lifecycle_counts)}`);

  if (report.global_diagnoses.length > 0) {
    lines.push('');
    lines.push('Global Diagnoses:');
    for (const diagnosis of report.global_diagnoses) {
      lines.push(`  [${diagnosis.severity.toUpperCase()}] ${diagnosis.code}: ${diagnosis.summary}`);
    }
  }

  if (report.top_streams.length > 0) {
    lines.push('');
    lines.push(`Top Streams (${report.top_streams.length}):`);
    lines.push(
      renderAsciiTable(
        [
          'Stream',
          'RX',
          'Useful',
          'Dup',
          'Aborted',
          'Ratio',
          'Pulls(ok/ab)',
          'vv_adv=F',
          'Primary Diagnosis',
        ],
        report.top_streams.map((stream) => [
          stream.stream_id,
          formatBytes(stream.total_rx_bytes),
          formatBytes(stream.useful_bytes),
          formatBytes(stream.dup_bytes),
          formatBytes(stream.aborted_rx_bytes),
          `${stream.amplification_ratio.toFixed(2)}x`,
          `${stream.pull_ok_count}/${stream.pull_abort_count}`,
          String(stream.vv_adv_false_count),
          stream.diagnoses[0]?.code ?? '-',
        ])
      )
    );

    const diagnosedStreams = report.top_streams.filter(
      (stream) => stream.diagnoses.length > 0 || report.filter_stream !== null
    );
    if (diagnosedStreams.length > 0) {
      lines.push('');
      lines.push('Causal Timelines & Root Causes:');
      for (const stream of diagnosedStreams) {
        lines.push(`  Stream ${stream.stream_id}${stream.ns ? ` (ns=${stream.ns})` : ''}:`);
        for (const diagnosis of stream.diagnoses) {
          lines.push(
            `    - [${diagnosis.severity.toUpperCase()}] ${diagnosis.code}: ${diagnosis.summary}`
          );
        }
        for (const entry of stream.timeline) {
          const causeSuffix = entry.cause ? ` <= ${entry.cause}` : '';
          lines.push(
            `    * ${formatIsoTime(entry.ts)} ${entry.ev}(${entry.kind}): ${entry.detail}${causeSuffix}`
          );
        }
        if (stream.timeline_truncated) {
          lines.push('    * ...(earlier routine events omitted due to timeline cap)');
        }
      }
    }
  }

  if (report.global_timeline.length > 0 && report.filter_stream === null) {
    lines.push('');
    lines.push('Global Connection / Lifecycle Timeline:');
    for (const entry of report.global_timeline) {
      const causeSuffix = entry.cause ? ` <= ${entry.cause}` : '';
      lines.push(
        `  * ${formatIsoTime(entry.ts)} ${entry.ev}(${entry.kind}): ${entry.detail}${causeSuffix}`
      );
    }
    if (report.global_timeline_truncated) {
      lines.push('  * ...(earlier routine events omitted due to timeline cap)');
    }
  }

  return lines.join('\n');
}
