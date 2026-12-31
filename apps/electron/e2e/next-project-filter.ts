import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

async function sessionIds(page: Page): Promise<string[]> {
  return page
    .getByTestId('next-session')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-session-id') ?? ''))
}

/**
 * Verifies real server-side `projectId` filtering against `next-seed.mts`
 * (`next-large`, `next-session-53/54` on `proj-other`, archived `next-session-59`)
 * and `catalog`'s `SessionSidebar` / `ProjectPicker` controls.
 */
export async function verifyNextProjectFilter(page: Page, projectId: string): Promise<void> {
  expect(projectId.trim().length).toBeGreaterThan(0)
  const picker = page.getByTestId('next-project-filter-picker')
  const filterSelect = page.getByTestId('next-project-filter-select')
  const archivedToggle = page.getByTestId('next-archived')
  const statusSelect = page.getByTestId('next-status-filter')

  // 1. Baseline unfiltered active list contains both main and other-project sessions.
  await expect(archivedToggle).toHaveAttribute('aria-pressed', 'false', wait)
  await expect.poll(() => sessionIds(page), wait).toContain('next-large')
  await expect.poll(() => sessionIds(page), wait).toContain('next-session-53')
  await expect.poll(() => sessionIds(page), wait).toContain('next-session-54')
  const baseline = await sessionIds(page)

  // 2. Selecting registered `projectId` filters out `proj-other` sessions on the server.
  await expect(picker).toHaveAttribute('data-loading', 'false', wait)
  await filterSelect.selectOption(projectId)
  await expect(filterSelect).toHaveValue(projectId, wait)
  await expect.poll(() => sessionIds(page), wait).toContain('next-large')
  await expect.poll(() => sessionIds(page), wait).not.toContain('next-session-53')
  await expect.poll(() => sessionIds(page), wait).not.toContain('next-session-54')

  // 3. Toggling archived resets `statusFilter` while preserving `projectId`.
  await statusSelect.selectOption('error')
  await expect(statusSelect).toHaveValue('error', wait)
  await archivedToggle.click()
  await expect(archivedToggle).toHaveAttribute('aria-pressed', 'true', wait)
  await expect(statusSelect).toHaveValue('', wait)
  await expect(filterSelect).toHaveValue(projectId, wait)
  await expect.poll(() => sessionIds(page), wait).toEqual(['next-session-59'])

  await archivedToggle.click()
  await expect(archivedToggle).toHaveAttribute('aria-pressed', 'false', wait)
  await expect(statusSelect).toHaveValue('', wait)
  await expect(filterSelect).toHaveValue(projectId, wait)
  await expect.poll(() => sessionIds(page), wait).not.toContain('next-session-59')
  await expect.poll(() => sessionIds(page), wait).not.toContain('next-session-53')
  await expect.poll(() => sessionIds(page), wait).not.toContain('next-session-54')

  // 4. Clearing the project filter restores the unfiltered active list.
  await filterSelect.selectOption('')
  await expect(filterSelect).toHaveValue('', wait)
  await expect.poll(() => sessionIds(page), wait).toEqual(baseline)
}
