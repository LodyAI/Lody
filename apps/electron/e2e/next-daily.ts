import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }
const day = '2024-02-28'

async function open(page: Page) {
  await page.getByTestId('next-tool-more').click()
  await page.getByTestId('next-tool-daily').click()
  const panel = page.getByTestId('next-daily-panel')
  const outline = panel.getByTestId('next-daily-outline')
  const input = panel.getByTestId('next-daily-input')
  const rows = panel.getByTestId('next-daily-row')
  const date = panel.getByTestId('next-daily-date')
  const save = panel.getByTestId('next-daily-save')
  await date.fill(day)
  await expect(outline).toHaveAttribute('data-date', day, wait)
  await expect(input).toBeEditable(wait)
  async function submit(text: string) {
    await input.fill(text)
    await save.click()
    await expect(outline).toHaveAttribute('data-state', 'saved', wait)
    await expect(input).toHaveValue('')
  }
  async function refresh() {
    await panel.getByTestId('next-daily-refresh').click()
    await expect(outline).toHaveAttribute('aria-busy', 'false', wait)
  }
  async function close() {
    await panel.getByTestId('next-daily-close').click()
    await expect(panel).toHaveCount(0)
  }
  return { panel, outline, input, rows, save, submit, refresh, close }
}

/** Use two actual windows in one newly seeded, disposable local workspace. */
export async function verifyNextDaily(first: Page, second: Page) {
  const a = await open(first)
  await expect(a.outline).toHaveAttribute('data-registered', 'false')
  await expect(a.panel.getByTestId('next-daily-empty')).toBeVisible()
  await a.submit('Synthetic note 🦊')
  await expect(a.rows).toHaveCount(1)
  const b = await open(second)
  await expect(b.rows).toContainText('Synthetic note 🦊', wait)

  await a.rows.getByTestId('next-daily-edit').click()
  await b.rows.getByTestId('next-daily-edit').click()
  await b.input.fill('Draft from the second window')
  await a.submit('First window updated 🦊')
  // Hidden Electron windows may have suspended their live wait. An explicit
  // read must also surface a version change without discarding the draft.
  await b.refresh()
  await expect(b.outline).toHaveAttribute('data-state', 'conflict', wait)
  await expect(b.rows).toContainText('First window updated 🦊')
  await expect(b.input).toHaveValue('Draft from the second window')
  await expect(b.save).toBeDisabled()
  await b.panel.getByTestId('next-daily-rebase').click()
  await b.save.click()
  await expect(b.outline).toHaveAttribute('data-state', 'saved', wait)
  await a.refresh()
  await expect(a.rows).toHaveCount(1)
  await expect(a.rows).toContainText('Draft from the second window', wait)

  await a.rows.getByTestId('next-daily-todo').click()
  const toggle = a.rows.getByTestId('next-daily-toggle')
  await expect(toggle).toBeEnabled(wait)
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeEnabled(wait)
  await expect(toggle).toBeChecked()
  await b.refresh()
  await expect(b.rows.getByTestId('next-daily-toggle')).toBeChecked(wait)

  await b.input.fill('Unsubmitted day-specific draft')
  await b.panel.getByTestId('next-daily-next-day').click()
  await expect(b.outline).toHaveAttribute('data-date', '2024-02-29', wait)
  await expect(b.input).toHaveValue('')
  await expect(b.panel.getByTestId('next-daily-empty')).toBeVisible()
  await b.panel.getByTestId('next-daily-previous-day').click()
  await expect(b.outline).toHaveAttribute('data-date', day, wait)
  await expect(b.input).toHaveValue('Unsubmitted day-specific draft')
  await b.panel.getByTestId('next-daily-cancel').click()
  await b.close()

  // Cross one complete visible page by writing through the real editor.
  for (let n = 2; n <= 21; n++) await a.submit(`Synthetic item ${n}`)
  await a.close()
  const reopened = await open(first)
  await expect(reopened.rows).toHaveCount(20, wait)
  await reopened.panel.getByTestId('next-daily-next').click()
  await expect(reopened.rows).toHaveCount(1, wait)
  await expect(reopened.rows).toContainText('Synthetic item 21')
  await reopened.panel.getByTestId('next-daily-previous').click()
  await expect(reopened.rows).toHaveCount(20, wait)
  await expect(reopened.rows.first().getByTestId('next-daily-toggle')).toBeChecked()
  await reopened.close()
}
