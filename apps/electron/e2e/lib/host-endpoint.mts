import { randomUUID } from 'node:crypto'
import { createSeededRng, deriveCaseSeed, resolveRoundSeed, type SeededRng } from './rng.mts'

const caseRngCache = new Map<string, SeededRng>()

/**
 * Returns a deterministic PRNG stream scoped to the current Playwright test case
 * (derived from `roundSeed + "\0" + title`), so single-case and full-round runs match.
 */
export function getCaseRng(info: {
  testId: string
  repeatEachIndex: number
  title: string
}): SeededRng {
  const key = `${info.testId}:${info.repeatEachIndex}`
  let rng = caseRngCache.get(key)
  if (!rng) {
    rng = createSeededRng(deriveCaseSeed(resolveRoundSeed(), info.title))
    caseRngCache.set(key, rng)
  }
  return rng
}

/**
 * On Unix, omit LODY_E2E_LOCAL_CLI_HOST_PORT so Electron and CLI share the per-dataDir
 * Unix domain socket with zero probe-then-bind port race. On Windows, assign a unique pipe.
 */
export function resolveLocalCliHostEnv(): Record<string, string> {
  if (process.platform === 'win32') {
    return {
      LODY_E2E_LOCAL_CLI_HOST_PIPE: String.raw`\\.\pipe\lody-e2e-${randomUUID().slice(0, 12)}`
    }
  }
  return {}
}
