import { copyFile, lstat, readdir, realpath } from 'node:fs/promises'
import { resolve, sep } from 'node:path'

export const SYNC_LOGS_DIR_NAME = 'sync-logs'
export const SYNC_LOG_RETENTION_DAYS = 7
export const SYNC_LOG_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
export const SYNC_LOG_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl(\.zst)?$/

export interface SyncLogEntry {
  readonly date: string
  readonly fileName: string
  readonly compressed: boolean
  readonly sizeBytes: number
  readonly mtimeMs: number
}

export type ExportSyncLogResult =
  | {
      readonly ok: true
      readonly canceled: false
      readonly date: string
      readonly fileName: string
      readonly bytesWritten: number
    }
  | {
      readonly ok: false
      readonly canceled: true
      readonly date: string
    }
  | {
      readonly ok: false
      readonly canceled: false
      readonly reason: 'invalid_date' | 'not_found' | 'unsafe_path' | 'copy_failed'
    }

export interface SyncLogsExporterOptions {
  readonly syncLogsDir: string
  readonly chooseSavePath: (defaults: {
    readonly date: string
    readonly defaultFileName: string
    readonly compressed: boolean
  }) => Promise<string | null>
  readonly now?: () => number
  readonly retentionDays?: number
}

export interface SyncLogsExporter {
  listRecent(): Promise<SyncLogEntry[]>
  exportLog(date: string): Promise<ExportSyncLogResult>
}

/**
 * Validates that `date` strictly matches `YYYY-MM-DD` and represents a real
 * calendar date, blocking path traversal, null bytes, and directory separators.
 */
export function parseStrictSyncLogDate(date: unknown): string | null {
  if (typeof date !== 'string') return null
  if (!SYNC_LOG_DATE_PATTERN.test(date)) return null
  const [yearStr, monthStr, dayStr] = date.split('-')
  const year = Number(yearStr)
  const month = Number(monthStr)
  const day = Number(dayStr)
  const parsed = new Date(Date.UTC(year, month - 1, day))
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null
  }
  return date
}

function dateToUtcDayMs(date: string): number {
  const [yearStr, monthStr, dayStr] = date.split('-')
  return Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr))
}

function isWithinRecentWindow(date: string, nowMs: number, retentionDays: number): boolean {
  const nowDate = new Date(nowMs)
  const todayUtcMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate())
  const entryUtcMs = dateToUtcDayMs(date)
  const oldestAllowedMs = todayUtcMs - Math.max(0, retentionDays - 1) * 24 * 60 * 60 * 1000
  return entryUtcMs >= oldestAllowedMs && entryUtcMs <= todayUtcMs + 24 * 60 * 60 * 1000
}

function isContainedInsideDir(rootRealPath: string, targetRealPath: string): boolean {
  return targetRealPath.startsWith(
    rootRealPath.endsWith(sep) ? rootRealPath : `${rootRealPath}${sep}`
  )
}

async function resolveSafeRegularLogFile(
  syncLogsDir: string,
  fileName: string
): Promise<{ path: string; sizeBytes: number; mtimeMs: number } | null> {
  const rootResolved = resolve(syncLogsDir)
  const candidateResolved = resolve(rootResolved, fileName)
  if (!isContainedInsideDir(rootResolved, candidateResolved)) {
    return null
  }
  try {
    const fileStat = await lstat(candidateResolved)
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return null
    }
    const [rootReal, candidateReal] = await Promise.all([
      realpath(rootResolved),
      realpath(candidateResolved)
    ])
    if (!isContainedInsideDir(rootReal, candidateReal)) {
      return null
    }
    return {
      path: candidateReal,
      sizeBytes: fileStat.size,
      mtimeMs: fileStat.mtimeMs
    }
  } catch {
    return null
  }
}

/**
 * Read-only local sync log lister and save-dialog exporter for `<data_dir>/sync-logs/`.
 */
export function createSyncLogsExporter(options: SyncLogsExporterOptions): SyncLogsExporter {
  const now = options.now ?? (() => Date.now())
  const retentionDays = options.retentionDays ?? SYNC_LOG_RETENTION_DAYS

  return {
    async listRecent(): Promise<SyncLogEntry[]> {
      let dirEntries
      try {
        dirEntries = await readdir(options.syncLogsDir, { withFileTypes: true })
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return []
        throw err
      }

      const nowMs = now()
      const byDate = new Map<string, SyncLogEntry>()

      for (const entry of dirEntries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue
        const match = SYNC_LOG_FILE_PATTERN.exec(entry.name)
        if (!match) continue
        const date = parseStrictSyncLogDate(match[1])
        if (!date || !isWithinRecentWindow(date, nowMs, retentionDays)) continue

        const resolved = await resolveSafeRegularLogFile(options.syncLogsDir, entry.name)
        if (!resolved) continue

        const compressed = match[2] === '.zst'
        const existing = byDate.get(date)
        if (existing && existing.compressed && !compressed) {
          continue
        }
        byDate.set(date, {
          date,
          fileName: entry.name,
          compressed,
          sizeBytes: resolved.sizeBytes,
          mtimeMs: resolved.mtimeMs
        })
      }

      return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date))
    },

    async exportLog(rawDate: string): Promise<ExportSyncLogResult> {
      const date = parseStrictSyncLogDate(rawDate)
      if (!date) {
        return { ok: false, canceled: false, reason: 'invalid_date' }
      }

      const candidates = [`${date}.jsonl.zst`, `${date}.jsonl`]
      let chosen:
        | { fileName: string; compressed: boolean; path: string; sizeBytes: number }
        | undefined

      for (const fileName of candidates) {
        const safeFile = await resolveSafeRegularLogFile(options.syncLogsDir, fileName)
        if (safeFile) {
          chosen = {
            fileName,
            compressed: fileName.endsWith('.zst'),
            path: safeFile.path,
            sizeBytes: safeFile.sizeBytes
          }
          break
        }
      }

      if (!chosen) {
        return { ok: false, canceled: false, reason: 'not_found' }
      }

      const targetPath = await options.chooseSavePath({
        date,
        defaultFileName: `lody-sync-${chosen.fileName}`,
        compressed: chosen.compressed
      })
      if (!targetPath) {
        return { ok: false, canceled: true, date }
      }

      const reverified = await resolveSafeRegularLogFile(options.syncLogsDir, chosen.fileName)
      if (!reverified) {
        return { ok: false, canceled: false, reason: 'unsafe_path' }
      }

      try {
        await copyFile(reverified.path, targetPath)
      } catch {
        return { ok: false, canceled: false, reason: 'copy_failed' }
      }

      return {
        ok: true,
        canceled: false,
        date,
        fileName: chosen.fileName,
        bytesWritten: reverified.sizeBytes
      }
    }
  }
}
