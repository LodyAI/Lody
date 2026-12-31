import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

async function sessionIds(page: Page): Promise<string[]> {
  return page
    .getByTestId('next-session')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-session-id') ?? ''))
}

async function selectedId(page: Page): Promise<string | null> {
  const loc = page.locator('[data-testid="next-session"][aria-selected="true"]')
  return (await loc.count()) > 0 ? loc.first().getAttribute('data-session-id') : null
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

  // 5. Switching to project or status filters from page 2 must drop stale rows and old cursors.
  const nextBtn = page.getByTestId('next-list-next')
  const prevBtn = page.getByTestId('next-list-prev')
  const goToPage2 = async () => {
    await expect(prevBtn).toBeDisabled(wait)
    await expect(nextBtn).toBeEnabled(wait)
    await nextBtn.click()
    await expect.poll(() => sessionIds(page), wait).not.toContain('next-large')
    await expect.poll(() => sessionIds(page), wait).toContain('next-session-19')
    await expect(prevBtn).toBeEnabled(wait)
    await expect(nextBtn).toBeDisabled(wait)
  }

  await goToPage2()
  const page2 = await sessionIds(page)
  await filterSelect.selectOption(projectId)
  await expect.poll(() => sessionIds(page), wait).toContain('next-large')
  await expect.poll(() => sessionIds(page), wait).not.toContain('next-session-53')
  await expect.poll(() => sessionIds(page), wait).not.toContain('next-session-54')
  await expect(prevBtn).toBeDisabled(wait)

  await filterSelect.selectOption('')
  await expect.poll(() => sessionIds(page), wait).toEqual(baseline)

  await goToPage2()
  await statusSelect.selectOption('error')
  await expect.poll(() => sessionIds(page), wait).toEqual(['next-session-56', 'next-session-55'])
  await expect(prevBtn).toHaveCount(0)
  await expect(nextBtn).toHaveCount(0)

  // Clearing restores normal pagination back to page 2 and page 1.
  await statusSelect.selectOption('')
  await expect.poll(() => sessionIds(page), wait).toEqual(baseline)
  await goToPage2()
  expect(await sessionIds(page)).toEqual(page2)
  await prevBtn.click()
  await expect.poll(() => sessionIds(page), wait).toEqual(baseline)

  // 6. Real IME composition keys inside `next-search` must not select a session or clear the filter;
  // normal Escape must still clear the filter afterwards without changing the active session.
  // Normal ArrowDown is verified separately after opening-read measurements (`verifyNextSearchArrowDown`).
  const searchInput = page.getByTestId('next-search')
  const headerTitle = page.locator('h1.nx-header-title')

  const imeQuery = 'Session 5'
  await searchInput.fill(imeQuery)
  await expect.poll(() => sessionIds(page), wait).toContain('next-session-58')
  await expect.poll(() => sessionIds(page), wait).toContain('next-session-57')
  const selectedBeforeIme = await selectedId(page)
  const headerBeforeIme = await headerTitle.textContent()

  const imeResults = await searchInput.evaluate((el) => {
    el.focus()
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '会' }))
    const fire = (key: string) => {
      const ev = new KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: true
      })
      el.dispatchEvent(ev)
      return ev.defaultPrevented
    }
    const down = fire('ArrowDown')
    const enter = fire('Enter')
    const esc = fire('Escape')
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '会' }))
    return { down, enter, esc }
  })
  expect(imeResults).toEqual({ down: false, enter: false, esc: false })
  await expect(searchInput).toHaveValue(imeQuery)
  expect(await selectedId(page)).toBe(selectedBeforeIme)
  expect(await headerTitle.textContent()).toBe(headerBeforeIme)

  await searchInput.focus()
  await searchInput.press('Escape')
  await expect(searchInput).toHaveValue('', wait)
  await expect.poll(() => sessionIds(page), wait).toEqual(baseline)
}

/**
 * Verifies normal `ArrowDown` session navigation and `Escape` clearing inside
 * `next-search`. Runs after opening-read assertions so switching away from
 * `next-large` cannot add extra history reads to `checkOpeningReads`.
 */
export async function verifyNextSearchArrowDown(page: Page): Promise<void> {
  const searchInput = page.getByTestId('next-search')
  await expect(searchInput).toHaveValue('', wait)
  const baseline = await sessionIds(page)
  expect(baseline.length).toBeGreaterThan(0)

  await searchInput.fill('Session 5')
  await expect.poll(() => sessionIds(page), wait).toContain('next-session-58')
  await expect.poll(() => sessionIds(page), wait).toContain('next-session-57')
  const selectedBefore = await selectedId(page)

  await searchInput.focus()
  await searchInput.press('ArrowDown')
  await expect.poll(() => selectedId(page), wait).not.toBe(selectedBefore)
  await searchInput.press('Escape')
  await expect(searchInput).toHaveValue('', wait)
  await expect.poll(() => sessionIds(page), wait).toEqual(baseline)
}
