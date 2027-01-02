import { createHash, randomBytes } from 'node:crypto'

export const DEFAULT_ROUND_SEED = 'lody-acceptance-v1'

export function resolveRoundSeed(explicit?: string | null): string {
  const value = explicit?.trim() || process.env.LODY_ACCEPTANCE_SEED?.trim()
  return value && value.length > 0 ? value : DEFAULT_ROUND_SEED
}

export function deriveCaseSeed(roundSeed: string, caseName: string): string {
  return createHash('sha256').update(`${roundSeed}\0${caseName}`).digest('hex').slice(0, 16)
}

export function caseSlug(caseName: string): string {
  const normalized = caseName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  const suffix = createHash('sha256').update(caseName).digest('hex').slice(0, 6)
  return `${normalized || 'case'}-${suffix}`
}

/**
 * Builds a slug for resources persisted in a global namespace on external backends
 * (e.g. workspace/organization slugs): keeps the deterministic seeded segment for
 * traceability while appending a per-run unique suffix to prevent cross-run collisions.
 */
export function deriveUniqueRunSlug(
  basePrefix: string,
  rng: SeededRng,
  uniqueRunId?: string
): { slug: string; seededPart: string; runSuffix: string } {
  const seededPart = rng.hex(6)
  const cleanedRunId = uniqueRunId?.replace(/[^a-z0-9]/gi, '').toLowerCase() ?? ''
  const runSuffix = cleanedRunId ? cleanedRunId.slice(-6) : randomBytes(3).toString('hex')
  return {
    slug: `${basePrefix}-${seededPart}-${runSuffix}`,
    seededPart,
    runSuffix
  }
}

export interface SeededRng {
  readonly seed: string
  next(): number
  int(minInclusive: number, maxInclusive: number): number
  hex(length: number): string
  uuid(): string
  token(prefix: string): string
  pick<T>(items: readonly T[]): T
  shuffle<T>(items: readonly T[]): T[]
}

/** Deterministic PRNG seeded from a string via SHA-256 + mulberry32. */
export function createSeededRng(seed: string): SeededRng {
  const digest = createHash('sha256').update(seed).digest()
  let state = digest.readUInt32LE(0) >>> 0

  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  const int = (minInclusive: number, maxInclusive: number): number => {
    if (!Number.isInteger(minInclusive) || !Number.isInteger(maxInclusive)) {
      throw new Error(`SeededRng.int expects integers, got [${minInclusive}, ${maxInclusive}]`)
    }
    if (maxInclusive < minInclusive) {
      throw new Error(`SeededRng.int max < min: [${minInclusive}, ${maxInclusive}]`)
    }
    return minInclusive + Math.floor(next() * (maxInclusive - minInclusive + 1))
  }

  const hex = (length: number): string => {
    let out = ''
    while (out.length < length) {
      const byte = Math.floor(next() * 256)
      out += byte.toString(16).padStart(2, '0')
    }
    return out.slice(0, length)
  }

  const uuid = (): string => {
    const raw = hex(32)
    const variant = ((parseInt(raw[16]!, 16) & 0x3) | 0x8).toString(16)
    return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-${variant}${raw.slice(17, 20)}-${raw.slice(20, 32)}`
  }

  const token = (prefix: string): string => `${prefix}-${hex(8)}`

  const pick = <T,>(items: readonly T[]): T => {
    if (items.length === 0) throw new Error('SeededRng.pick called with empty array')
    return items[int(0, items.length - 1)]!
  }

  const shuffle = <T,>(items: readonly T[]): T[] => {
    const out = [...items]
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = int(0, i)
      const tmp = out[i]!
      out[i] = out[j]!
      out[j] = tmp
    }
    return out
  }

  return { seed, next, int, hex, uuid, token, pick, shuffle }
}
