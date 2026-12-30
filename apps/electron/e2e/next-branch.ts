import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the Next branch/relations panel against the active LARGE_SESSION_ID window.
 *
 * Seeded data needed for full positive assertions beyond empty/error paths:
 * - A completed assistant turn ID on LARGE_SESSION_ID for a positive `fork` assertion.
 * - A second unarchived root session ID to test positive `setParent` + detach round-trip.
 * - A dirty git worktree on the source project to trigger SOURCE_WORKTREE_DIRTY confirmation.
 */
export async function verifyNextBranch(first: Page) {
  const composer = first.getByTestId('next-input')
  const original = await composer.inputValue()
  const dialog = first.getByTestId('next-workspace-tool')
  const more = first.getByTestId('next-tool-more')

  await more.click()
  await first.getByTestId('next-tool-branch').click()
  await expect(dialog).toHaveAttribute('data-tool', 'branch', wait)
  const panel = dialog.getByTestId('next-branch-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // Honest read-only relations state: children index is explicitly unavailable.
  await expect(panel.getByTestId('next-branch-relations')).toBeVisible(wait)
  await expect(panel.getByTestId('next-branch-children-unavailable')).toBeVisible(wait)
  await expect(panel.getByTestId('next-branch-parent-session')).toBeVisible(wait)
  await expect(panel.getByTestId('next-branch-parent-conversation')).toBeVisible(wait)

  // Unsupported capabilities must not expose fake controls.
  await expect(panel.getByTestId('next-branch-new-child')).toHaveCount(0)
  await expect(panel.getByTestId('next-branch-proposal-decide')).toHaveCount(0)

  // Context switch disables side-panel placement for non-shared targets.
  const sidePanel = panel.getByTestId('next-branch-side-panel')
  await sidePanel.check()
  await expect(sidePanel).toBeChecked()
  await panel.getByTestId('next-branch-context').selectOption('new-worktree')
  await expect(sidePanel).toBeDisabled()
  await expect(sidePanel).not.toBeChecked()
  await panel.getByTestId('next-branch-context').selectOption('shared')
  await expect(sidePanel).toBeEnabled()

  // Invalid/missing parent must surface a real error and preserve user input.
  const parentInput = panel.getByTestId('next-branch-parent-input')
  await parentInput.fill('missing-parent-session-id')
  await panel.getByTestId('next-branch-parent-save').click()
  await expect(panel.getByTestId('next-branch-notice')).toHaveAttribute('data-tone', 'error', wait)
  await expect(parentInput).toHaveValue('missing-parent-session-id')

  // Non-existent turn ID must fail honestly without crashing or clearing input.
  const turnInput = panel.getByTestId('next-branch-turn-input')
  await turnInput.fill('non-existent-turn-id')
  await panel.getByTestId('next-branch-fork').click()
  await expect(panel.getByTestId('next-branch-notice')).toHaveAttribute('data-tone', 'error', wait)
  await expect(turnInput).toHaveValue('non-existent-turn-id')

  await panel.getByTestId('next-branch-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  await expect(composer).toHaveValue(original)
}
