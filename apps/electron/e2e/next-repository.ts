import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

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
    const wtList = panel.getByTestId('next-repo-worktrees-list')
    const wtEmpty = panel.getByTestId('next-repo-worktrees-empty')
    await expect(wtList.or(wtEmpty)).toBeVisible(wait)
    if (await wtList.isVisible()) {
      const text = (await wtList.textContent()) ?? ''
      expect(text).not.toMatch(/\/(?:private|tmp|Users|home)\//)
    }

    await panel.getByTestId('next-repo-tab-status').click()
    await panel.getByTestId('next-repository-refresh').click()
    await expect(summary).toBeVisible(wait)
    await expect(panel.getByTestId('next-repository-notice')).toHaveCount(0)
  }

  await panel.getByTestId('next-repository-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
}
