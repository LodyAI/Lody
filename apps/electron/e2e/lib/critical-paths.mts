import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export interface ManifestSpecEntry {
  file: string
  migrated: boolean
  expectedCases: number
  lane: 'core' | 'extended' | 'canonical' | 'scale'
  /** Defaults to 'cloud' when omitted. */
  buildMode?: 'cloud' | 'local'
  /** Clarifies whether scale/benchmark specs synthesize data or require real user data. */
  dataKind?: 'synthetic' | 'synthetic_scale' | 'real_data_required'
  note?: string
}

export interface MatrixTestCell {
  spec: string
  case: string
  notApplicable?: false
  note?: string
}

export interface MatrixNotApplicableCell {
  notApplicable: true
  reason: string
}

export type MatrixCell = MatrixTestCell | MatrixNotApplicableCell

export interface CriticalPathEntry {
  id: string
  label: string
  matrix: {
    roost: { mock: MatrixCell | null; external: MatrixCell | null }
    loro: { mock: MatrixCell | null; external: MatrixCell | null }
  }
  /** Explains which interface is missing when an external cell is null. */
  externalMissingInterface?: { roost?: string; loro?: string }
}

export interface CriticalPathManifest {
  schemaVersion: 1
  description: string
  specs: ManifestSpecEntry[]
  paths: CriticalPathEntry[]
}

export interface CoverageGap {
  pathId: string
  format: 'roost' | 'loro'
  backend: 'mock' | 'external'
  reason: 'unmapped' | 'not_run' | 'not_applicable' | 'skipped' | 'failed'
  detail?: string
}

export interface CoverageReport {
  totalCells: number
  applicableCells: number
  notApplicableCells: number
  mappedCells: number
  coveredCells: number
  gaps: CoverageGap[]
  specCountMismatches: Array<{ file: string; expected: number; actual: number; executed: number }>
}

export type CaseOutcomeStatus =
  | 'passed'
  | 'failed'
  | 'env_fault'
  | 'not_applicable'
  | 'skipped'
  | 'allowed_skip'

export function loadCriticalPathManifest(manifestPath: string): CriticalPathManifest {
  return JSON.parse(readFileSync(resolve(manifestPath), 'utf8')) as CriticalPathManifest
}

export function evaluateCriticalPathCoverage(params: {
  manifest: CriticalPathManifest
  executedSpecs: Map<string, Array<{ title: string; status: CaseOutcomeStatus }>>
  activeBackend: 'mock' | 'external'
  allowSkipSpecs?: ReadonlySet<string>
}): CoverageReport {
  const { manifest, executedSpecs, activeBackend, allowSkipSpecs } = params
  const gaps: CoverageGap[] = []
  let totalCells = 0
  let applicableCells = 0
  let notApplicableCells = 0
  let mappedCells = 0
  let coveredCells = 0

  for (const pathEntry of manifest.paths) {
    for (const format of ['roost', 'loro'] as const) {
      for (const backend of ['mock', 'external'] as const) {
        totalCells += 1
        const cell = pathEntry.matrix[format][backend]
        if (cell && cell.notApplicable === true) {
          notApplicableCells += 1
          continue
        }
        applicableCells += 1
        if (!cell) {
          const detail =
            backend === 'external' ? pathEntry.externalMissingInterface?.[format] : undefined
          gaps.push({
            pathId: pathEntry.id,
            format,
            backend,
            reason: 'unmapped',
            ...(detail ? { detail } : {})
          })
          continue
        }
        mappedCells += 1
        if (backend !== activeBackend) {
          gaps.push({
            pathId: pathEntry.id,
            format,
            backend,
            reason: 'not_run',
            ...(cell.note ? { detail: cell.note } : {})
          })
          continue
        }
        const results = executedSpecs.get(cell.spec)
        if (!results) {
          gaps.push({ pathId: pathEntry.id, format, backend, reason: 'not_run' })
          continue
        }
        const match = results.filter((r) => r.title.toLowerCase().includes(cell.case.toLowerCase()))
        if (match.length === 0) {
          gaps.push({ pathId: pathEntry.id, format, backend, reason: 'not_run' })
        } else if (match.every((r) => r.status === 'passed')) {
          coveredCells += 1
        } else if (match.some((r) => r.status === 'skipped' || r.status === 'allowed_skip')) {
          gaps.push({ pathId: pathEntry.id, format, backend, reason: 'skipped' })
        } else if (match.some((r) => r.status === 'not_applicable')) {
          gaps.push({ pathId: pathEntry.id, format, backend, reason: 'not_applicable' })
        } else {
          gaps.push({ pathId: pathEntry.id, format, backend, reason: 'failed' })
        }
      }
    }
  }

  const specCountMismatches: CoverageReport['specCountMismatches'] = []
  for (const specEntry of manifest.specs) {
    const actualResults = executedSpecs.get(specEntry.file)
    if (!actualResults) continue
    const executed = actualResults.filter(
      (r) => r.status === 'passed' || r.status === 'failed' || r.status === 'env_fault'
    ).length
    const isAllowedSkipSpec = allowSkipSpecs?.has(specEntry.file) ?? false
    if (
      actualResults.length !== specEntry.expectedCases ||
      (!isAllowedSkipSpec && executed !== specEntry.expectedCases)
    ) {
      specCountMismatches.push({
        file: specEntry.file,
        expected: specEntry.expectedCases,
        actual: actualResults.length,
        executed
      })
    }
  }

  return {
    totalCells,
    applicableCells,
    notApplicableCells,
    mappedCells,
    coveredCells,
    gaps,
    specCountMismatches
  }
}
