import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '../../../../e2e/node_modules/@playwright/test'
import { expect } from '../../../../e2e/node_modules/@playwright/test'
import { waitForCondition } from './diagnostics.mts'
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

/**
 * Selects `projectName` in the project picker without racing `isVisible()` against
 * the button label flipping from "Select a project" to the already-selected project name.
 */
export async function selectProject(
  page: Page,
  projectName: string,
  options?: { scope?: Locator; timeoutMs?: number }
): Promise<void> {
  const scope = options?.scope
  const timeoutMs = options?.timeoutMs ?? 15000
  const target = scope ?? page
  const selectedBtn = target.getByRole('button', { name: projectName, exact: true }).first()
  const pickBtn = target.getByRole('button', { name: 'Select a project' }).first()

  await waitForCondition(
    `project "${projectName}" selected`,
    async () => {
      if (await selectedBtn.isVisible().catch(() => false)) return true
      if (await pickBtn.isVisible().catch(() => false)) {
        try {
          await pickBtn.click({ timeout: 2000 })
        } catch {
          // Button text may have transitioned from "Select a project" to the target name.
          return await selectedBtn.isVisible().catch(() => false)
        }
        const search = page.getByPlaceholder('Search projects')
        const searchVisible = await search
          .waitFor({ state: 'visible', timeout: 5000 })
          .then(() => true)
          .catch(() => false)
        if (searchVisible) {
          await search.fill(projectName)
          await page.getByText(projectName, { exact: true }).first().click({ timeout: 5000 })
        }
      }
      return await selectedBtn.isVisible().catch(() => false)
    },
    {
      timeoutMs,
      pollMs: 100,
      getState: async () => ({
        selectedVisible: await selectedBtn.isVisible().catch(() => false),
        placeholderVisible: await pickBtn.isVisible().catch(() => false)
      })
    }
  )
  await expect(selectedBtn).toBeVisible({ timeout: 5000 })
}
