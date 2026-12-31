import { expect, type Locator, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }
const agentId = 'nx-ag-item-cfg-next-scripted-acp'

async function open(page: Page) {
  await expect(
    page.locator('[data-testid="next-session"][data-session-id="next-large"]')
  ).toHaveAttribute('aria-selected', 'true', wait)
  await page.getByTestId('next-tool-agents').click()
  const panel = page.getByTestId('nx-agents-panel')
  await expect(panel.getByTestId(agentId)).toHaveAttribute('aria-selected', 'true', wait)
  return panel
}

async function close(panel: Locator) {
  await panel.getByRole('button', { name: /^(Close|关闭)$/u }).click()
  await expect(panel).toHaveCount(0)
}

async function options(panel: Locator) {
  await panel.getByTestId('nx-ag-tab-options').click()
  const style = panel.getByRole('combobox', { name: 'Reply style', exact: true })
  await expect(style).toBeEnabled(wait)
  return style
}

async function expectStored(panel: Locator, style: Locator, value: 'brief' | 'detailed') {
  await expect(style).toBeEnabled(wait)
  await expect(style).toHaveValue('')
  await expect(style.locator('option:checked')).toContainText('(' + value + ')', wait)
  await expect(panel.getByTestId('nx-ag-apply')).toBeDisabled()
}

async function apply(panel: Locator) {
  await panel.getByTestId('nx-ag-apply').click()
  await expect(panel.getByRole('status')).toHaveText(
    /^(Session updated\.|已更新当前会话。)$/u,
    wait
  )
}

/** Run after the last turn of the seeded two-window scenario has settled. */
export async function verifyAgentSettings(first: Page, second: Page) {
  // Probe only once. Both windows must stage their choices from the same
  // catalog, so the conflict below is caused by the session edit itself.
  const a = await open(first)
  await a.getByTestId('nx-ag-probe').click()
  await expect(a.getByRole('status')).toContainText(/^(Probed:|已探测：)/u, wait)
  await a.getByRole('button', { name: 'Scripted Quick', exact: true }).click()
  await expect(a.getByTestId('nx-ag-apply')).toBeEnabled(wait)
  const aStyle = await options(a)
  await aStyle.selectOption('brief')

  const b = await open(second)
  const bStyle = await options(b)
  await bStyle.selectOption('detailed')
  await expect(b.getByTestId('nx-ag-apply')).toBeEnabled()

  await apply(a)
  await expectStored(a, aStyle, 'brief')
  await expect(bStyle).toHaveValue('detailed')
  await b.getByTestId('nx-ag-apply').click()
  await expect(b.getByRole('status')).toContainText(
    /Session or settings changed|会话或配置已变更/u,
    wait
  )

  // Re-select after the stale edit. The winning value must be visible before
  // the user makes a new, explicit change from this window.
  const row = b.getByTestId(agentId)
  await expect(row).toHaveAttribute('aria-selected', 'false', wait)
  await row.click()
  const refreshed = await options(b)
  await expectStored(b, refreshed, 'brief')
  await refreshed.selectOption('detailed')
  await apply(b)
  await expectStored(b, refreshed, 'detailed')
  await close(b)
  await close(a)

  // A fresh panel must see both the model chosen by A and the option changed
  // by B. Selecting the stored model is a no-op, switching to another is not.
  const reopened = await open(first)
  const quick = reopened.getByRole('button', { name: 'Scripted Quick', exact: true })
  await quick.click()
  await expect(quick).toHaveAttribute('aria-selected', 'true')
  await expect(reopened.getByTestId('nx-ag-apply')).toBeDisabled()
  await reopened.getByRole('button', { name: 'Scripted Standard', exact: true }).click()
  await expect(reopened.getByTestId('nx-ag-apply')).toBeEnabled()
  await quick.click()
  await expectStored(reopened, await options(reopened), 'detailed')
  await close(reopened)

  // Compact composer picker loads one page per tab on demand and updates only the target session.
  await expect(first.getByTestId('next-composer-model-popover')).toHaveCount(0)
  const siblingRow = second
    .locator('[data-testid="next-session"]:not([data-session-id="next-large"])')
    .first()
  await expect(siblingRow).toBeVisible(wait)
  await siblingRow.click()
  await expect(siblingRow).toHaveAttribute('aria-selected', 'true', wait)

  await second.getByTestId('next-composer-model-toggle').click()
  const siblingPopover = second.getByTestId('next-composer-model-popover')
  await expect(siblingPopover).toBeVisible(wait)
  const siblingModelSelect = siblingPopover.getByTestId('next-composer-model-select')
  await expect(siblingModelSelect).toBeEnabled(wait)
  const siblingModel = await siblingModelSelect.inputValue()
  await siblingPopover.getByTestId('next-composer-tab-options').click()
  const siblingStyleSelect = siblingPopover.getByTestId('next-composer-option-reply_style')
  await expect(siblingStyleSelect).toBeEnabled(wait)
  const siblingStyle = await siblingStyleSelect.inputValue()
  await second.keyboard.press('Escape')
  await expect(siblingPopover).toHaveCount(0)

  const firstToggle = first.getByTestId('next-composer-model-toggle')
  await firstToggle.click()
  const picker = first.getByTestId('next-composer-model-popover')
  await expect(picker).toBeVisible(wait)
  const pickerModel = picker.getByTestId('next-composer-model-select')
  await expect(pickerModel).toHaveValue('scripted-quick', wait)
  await expect(picker.getByTestId('next-composer-model-apply')).toBeDisabled()
  await pickerModel.selectOption('scripted-standard')
  await picker.getByTestId('next-composer-tab-options').click()
  const pickerStyle = picker.getByTestId('next-composer-option-reply_style')
  await expect(pickerStyle).toHaveValue('detailed', wait)
  await pickerStyle.selectOption('brief')
  await expect(picker.getByTestId('next-composer-model-apply')).toBeEnabled()
  await picker.getByTestId('next-composer-model-apply').click()
  await expect(picker).toHaveCount(0, wait)
  await expect(firstToggle).toContainText('scripted-standard', wait)

  // Reopening on target session reads persisted values and a fresh CAS token from Rust.
  await firstToggle.click()
  const reloaded = first.getByTestId('next-composer-model-popover')
  await reloaded.getByTestId('next-composer-tab-models').click()
  await expect(reloaded.getByTestId('next-composer-model-select')).toHaveValue(
    'scripted-standard',
    wait
  )
  await reloaded.getByTestId('next-composer-tab-options').click()
  await expect(reloaded.getByTestId('next-composer-option-reply_style')).toHaveValue('brief', wait)
  await first.keyboard.press('Escape')
  await expect(reloaded).toHaveCount(0)

  // Sibling session remains untouched.
  await second.getByTestId('next-composer-model-toggle').click()
  const siblingAfter = second.getByTestId('next-composer-model-popover')
  await siblingAfter.getByTestId('next-composer-tab-models').click()
  await expect(siblingAfter.getByTestId('next-composer-model-select')).toHaveValue(
    siblingModel,
    wait
  )
  await siblingAfter.getByTestId('next-composer-tab-options').click()
  await expect(siblingAfter.getByTestId('next-composer-option-reply_style')).toHaveValue(
    siblingStyle,
    wait
  )
  await second.keyboard.press('Escape')
  await expect(siblingAfter).toHaveCount(0)
  await second.locator('[data-testid="next-session"][data-session-id="next-large"]').click()
}
