import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }
type Tool = 'goals' | 'interactions' | 'schedule' | 'terminal'

/** The tools fixture has one local project, a real scripted ACP and an idle conversation. */
export async function verifyNextServices(first: Page, second: Page) {
  const composer = first.getByTestId('next-input')
  const original = await composer.inputValue()
  const open = async (tool: Tool, page = first) => {
    const dialog = page.getByTestId('next-workspace-tool')
    await page.getByTestId('next-tool-more').click()
    await page.getByTestId(`next-tool-${tool}`).click()
    await expect(dialog).toHaveAttribute('data-tool', tool, wait)
    const panel = dialog.getByTestId(`next-${tool}-panel`)
    await expect(panel).toBeVisible(wait)
    await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    return panel
  }
  const close = async (tool: Tool, page = first) => {
    const more = page.getByTestId('next-tool-more')
    const dialog = page.getByTestId('next-workspace-tool')
    await dialog.getByTestId(`next-${tool}-close`).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  }

  const goals = await open('goals')
  const objective = goals.getByTestId('next-goal-input')
  await expect(goals.getByTestId('next-goal-set')).toBeEnabled(wait)
  await objective.fill('Unsaved goal draft')
  await goals.getByTestId('next-goals-refresh').click()
  await expect(goals.getByTestId('next-goal-set')).toBeEnabled(wait)
  await expect(objective).toHaveValue('Unsaved goal draft')
  await close('goals')

  const approvals = await open('interactions')
  await expect(approvals.getByTestId('next-interactions-empty')).toBeVisible(wait)
  await expect(approvals.getByTestId('next-interaction-submit')).toHaveCount(0)
  await close('interactions')

  const schedules = await open('schedule')
  const title = 'Next manual schedule'
  const prompt = 'Summarize this synthetic project'
  await schedules.getByTestId('next-schedule-new').click()
  await schedules.getByTestId('next-schedule-title').fill(title)
  await schedules.getByTestId('next-schedule-agent').selectOption('cfg-next-scripted-acp')
  await expect(schedules.getByTestId('next-schedule-trigger')).toHaveValue('manual')
  await schedules.getByTestId('next-schedule-prompt').fill(prompt)
  await schedules.getByTestId('next-schedule-save').click()
  const initialRow = schedules.getByTestId('next-schedule-row').filter({ hasText: title })
  await expect(initialRow).toBeVisible(wait)
  await initialRow.getByTestId('next-schedule-details').click()
  const firstTitle = schedules.getByTestId('next-schedule-title')
  await expect(firstTitle).toHaveValue(title, wait)
  await expect(schedules.getByTestId('next-schedule-prompt')).toHaveValue(prompt)
  await expect(schedules.getByTestId('next-schedule-save')).toBeDisabled()

  // Stage two edits against one actual version before either window writes.
  const other = await open('schedule', second)
  const secondRow = other.getByTestId('next-schedule-row')
  await secondRow.filter({ hasText: title }).getByTestId('next-schedule-details').click()
  const secondPrompt = other.getByTestId('next-schedule-prompt')
  const secondTitle = other.getByTestId('next-schedule-title')
  const secondSave = other.getByTestId('next-schedule-save')
  const revisedTitle = 'Edited manual schedule'
  const revisedPrompt = 'List the synthetic project changes'
  await expect(secondPrompt).toHaveValue(prompt, wait)
  await secondPrompt.fill(revisedPrompt)
  await firstTitle.fill(revisedTitle)
  await schedules.getByTestId('next-schedule-save').click()
  const row = schedules.getByTestId('next-schedule-row').filter({ hasText: revisedTitle })
  await expect(row).toBeVisible(wait)

  await secondSave.click()
  const review = other.getByTestId('next-schedule-review')
  await expect(review).toHaveAttribute('data-state', 'stale', wait)
  await expect(secondPrompt).toHaveValue(revisedPrompt)
  await expect(secondTitle).toHaveValue(title)
  await expect(secondSave).toBeDisabled()
  await review.getByTestId('next-schedule-check').click()
  await expect(review.getByTestId('next-schedule-current-title')).toHaveText(revisedTitle, wait)
  await expect(review.getByTestId('next-schedule-current-prompt')).toHaveText(prompt)
  await review.getByTestId('next-schedule-reapply').click()
  await expect(secondTitle).toHaveValue(revisedTitle)
  await expect(secondPrompt).toHaveValue(revisedPrompt)
  await secondSave.click()
  await expect(secondRow.filter({ hasText: revisedTitle })).toBeVisible(wait)
  await close('schedule', second)
  await close('schedule')

  const reopened = await open('schedule')
  await row.getByTestId('next-schedule-details').click()
  await expect(firstTitle).toHaveValue(revisedTitle, wait)
  await expect(reopened.getByTestId('next-schedule-prompt')).toHaveValue(revisedPrompt)
  await expect(reopened.getByTestId('next-schedule-agent-id')).toHaveText('cfg-next-scripted-acp')
  await expect(reopened.getByTestId('next-schedule-trigger')).toHaveValue('manual')
  await expect(reopened.getByTestId('next-schedule-save')).toBeDisabled()
  await first.keyboard.press('Escape')
  await row.getByTestId('next-schedule-delete').click()
  await row.getByTestId('next-schedule-confirm-delete').click()
  await expect(row).toHaveCount(0, wait)
  await expect(schedules.getByTestId('next-schedule-empty')).toBeVisible(wait)
  await close('schedule')
  await open('schedule', second)
  await expect(other.getByTestId('next-schedule-empty')).toBeVisible(wait)
  await close('schedule', second)

  const terminals = await open('terminal')
  await terminals.getByTestId('next-terminal-open').click()
  const canvas = terminals.getByTestId('next-terminal-canvas')
  await expect(canvas).toHaveAttribute('data-ready', 'true', wait)
  await terminals.getByTestId('next-terminal-detach').click()
  await terminals.getByTestId('next-terminal-item').click()
  await expect(canvas).toHaveAttribute('data-ready', 'true', wait)
  await canvas.locator('textarea').focus()
  await first.keyboard.type('exit 17')
  await first.keyboard.press('Enter')
  await expect(terminals.getByTestId('next-terminal-exit')).toHaveAttribute('data-code', '17', wait)
  await close('terminal')
  await expect(composer).toHaveValue(original)
}
