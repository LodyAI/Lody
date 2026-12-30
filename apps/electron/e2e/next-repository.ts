import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }
const WORKTREE_STATUSES = ['active', 'detached', 'locked', 'prunable', 'bare']

async function assertWorktreeRowsSafe(
  panel: ReturnType<Page['getByTestId']>,
  prefix: 'next-repo-worktrees' | 'next-repo-project-worktrees',
  rowTestId: string
): Promise<void> {
  const list = panel.getByTestId(`${prefix}-list`)
  const empty = panel.getByTestId(`${prefix}-empty`)
  await expect(list.or(empty)).toBeVisible(wait)
  if (await list.isVisible()) {
    const text = (await list.textContent()) ?? ''
    expect(text).not.toMatch(/\/(?:private|tmp|Users|home)\//)
    const rows = panel.getByTestId(rowTestId)
    const count = await rows.count()
    for (let i = 0; i < count; i += 1) {
      const status = await rows.nth(i).getAttribute('data-status')
      if (status !== null) {
        expect(WORKTREE_STATUSES).toContain(status)
      }
    }
  }
  const current = panel.getByTestId(`${prefix}-current`)
  if (await current.isVisible()) {
    const currentText = (await current.textContent()) ?? ''
    expect(currentText).not.toMatch(/\/(?:private|tmp|Users|home)\//)
  }
}

/**
 * Verifies the K3 Repository panel for a window that has already selected a
 * local-project session (e.g. `LARGE_SESSION_ID`). Checks honest empty states
 * when the fixture is non-git, or read/pagination/privacy invariants when it is git.
 */
export async function verifyNextRepository(first: Page): Promise<void> {
  const more = first.getByTestId('next-tool-more')
  const dialog = first.getByTestId('next-workspace-tool')
  await more.click()
  await first.getByTestId('next-tool-repository').click()
  await expect(dialog).toHaveAttribute('data-tool', 'repository', wait)
  const panel = dialog.getByTestId('next-repository-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  const nonGit = panel.getByTestId('next-repo-non-git')
  const summary = panel.getByTestId('next-repo-summary')
  await expect(summary.or(nonGit)).toBeVisible(wait)

  if (await nonGit.isVisible()) {
    // Fixture project has no `.git`; verify no fake data is shown and close cleanly.
    await expect(panel.getByTestId('next-repo-tab-status')).toHaveCount(0)
  } else {
    const statusList = panel.getByTestId('next-repo-status-list')
    const statusEmpty = panel.getByTestId('next-repo-status-empty')
    await expect(statusList.or(statusEmpty)).toBeVisible(wait)

    // Switch across lazy-loaded tabs and verify zero absolute disk paths leak.
    await panel.getByTestId('next-repo-tab-branches').click()
    await expect(
      panel.getByTestId('next-repo-branches-list').or(panel.getByTestId('next-repo-branches-empty'))
    ).toBeVisible(wait)

    await panel.getByTestId('next-repo-tab-commits').click()
    await expect(
      panel.getByTestId('next-repo-commits-list').or(panel.getByTestId('next-repo-commits-empty'))
    ).toBeVisible(wait)

    await panel.getByTestId('next-repo-tab-worktrees').click()
    await assertWorktreeRowsSafe(panel, 'next-repo-worktrees', 'next-repo-worktree-row')

    await panel.getByTestId('next-repo-tab-status').click()
    await panel.getByTestId('next-repository-refresh').click()
    await expect(summary).toBeVisible(wait)
    await expect(panel.getByTestId('next-repository-notice')).toHaveCount(0)
  }

  await panel.getByTestId('next-repository-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
}

async function selectPagedProject(
  panel: ReturnType<Page['getByTestId']>,
  prefix: string,
  projectId: string
): Promise<void> {
  const picker = panel.getByTestId(`${prefix}-picker`)
  const select = panel.getByTestId(`${prefix}-select`)
  const nextBtn = panel.getByTestId(`${prefix}-next`)
  await expect(picker).toBeVisible(wait)
  await expect(picker).toHaveAttribute('data-loading', 'false', wait)
  for (let page = 0; page < 10; page += 1) {
    const hasOption = await select
      .locator('option')
      .evaluateAll(
        (opts, id) => opts.some((opt) => (opt as HTMLOptionElement).value === id),
        projectId
      )
    if (hasOption) {
      await select.selectOption(projectId)
      return
    }
    if ((await nextBtn.count()) === 0) break
    await nextBtn.click()
    await expect(picker).toHaveAttribute('data-loading', 'false', wait)
  }
  throw new Error(`Registered project option not found in paginated picker: ${prefix}`)
}

/**
 * Verifies read-only `projectWorktrees` lookup when no session is selected.
 * Selects a registered project via the paginated picker (no manual ID input)
 * and leaks no absolute disk paths on result.
 */
export async function verifyNextProjectWorktrees(first: Page, projectId: string): Promise<void> {
  expect(projectId.trim().length).toBeGreaterThan(0)
  const more = first.getByTestId('next-tool-more')
  const dialog = first.getByTestId('next-workspace-tool')
  await more.click()
  await first.getByTestId('next-tool-repository').click()
  await expect(dialog).toHaveAttribute('data-tool', 'repository', wait)
  const panel = dialog.getByTestId('next-repository-panel')
  const lookup = panel.getByTestId('next-repo-project-worktrees')
  await expect(lookup).toBeVisible(wait)
  await expect(panel.getByTestId('next-repo-project-id')).toHaveCount(0)

  await selectPagedProject(panel, 'next-repo-project', projectId)

  const list = panel.getByTestId('next-repo-project-worktrees-list')
  const empty = panel.getByTestId('next-repo-project-worktrees-empty')
  const notice = panel.getByTestId('next-repository-notice')
  await expect(list.or(empty).or(notice)).toBeVisible(wait)
  if ((await list.isVisible().catch(() => false)) || (await empty.isVisible().catch(() => false))) {
    await assertWorktreeRowsSafe(
      panel,
      'next-repo-project-worktrees',
      'next-repo-project-worktrees-row'
    )
  } else {
    const noticeText = (await notice.textContent()) ?? ''
    expect(noticeText).not.toMatch(/\/(?:private|tmp|Users|home)\//)
  }

  await panel.getByTestId('next-repository-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
}
