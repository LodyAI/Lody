import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }

/**
 * Verifies the K2 Catalog panel (`mcp`, `role`, `shortcut`) on a window that
 * has already selected a valid session (e.g. LARGE_SESSION_ID).
 *
 * Fixture data expectations (no fake rows are synthesized by the UI):
 * - `mcp`: `{ws}:wf:workspace` key `["mcpServer", id]`
 * - `role`: `{ws}:wf:workspace` key `["agentRole", id]` + an enabled, non-needsReview local agent
 * - `shortcut`: `{ws}:shortcut-index` key `["promptShortcut", id]` (`{ kind: "active", entry: ... }`)
 */
export async function verifyNextCatalog(first: Page) {
  const more = first.getByTestId('next-tool-more')
  const dialog = first.getByTestId('next-workspace-tool')
  await more.click()
  await first.getByTestId('next-tool-catalog').click()
  await expect(dialog).toHaveAttribute('data-tool', 'catalog', wait)
  const panel = dialog.getByTestId('next-catalog-panel')
  await expect(panel).toBeVisible(wait)
  await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)

  // MCP tab: never exposes create or raw connection fields.
  await expect(panel.getByTestId('next-catalog-tab-mcp')).toHaveAttribute('aria-selected', 'true')
  await expect(panel.getByTestId('next-catalog-total')).toBeVisible(wait)
  await expect(panel.getByTestId('next-catalog-new')).toHaveCount(0)
  const mcpEmpty = panel.locator('[data-testid="next-catalog-empty"][data-kind="mcp"]')
  const mcpRows = panel.locator('[data-testid="next-catalog-row"][data-kind="mcp"]')
  await expect(mcpEmpty.or(mcpRows.first())).toBeVisible(wait)
  if ((await mcpRows.count()) > 0) {
    await mcpRows.first().getByTestId('next-catalog-details').click()
    await expect(panel.getByTestId('next-catalog-mcp-flags')).toBeVisible(wait)
    await expect(panel.locator('input[type="password"]')).toHaveCount(0)
  }

  // Role tab: verifies create flow when an eligible local agent exists, or explicit empty state.
  await panel.getByTestId('next-catalog-tab-role').click()
  await expect(panel.getByTestId('next-catalog-tab-role')).toHaveAttribute('aria-selected', 'true')
  const createBtn = panel.getByTestId('next-catalog-new')
  await expect(createBtn).toBeVisible(wait)
  await createBtn.click()
  const noAgents = panel.getByTestId('next-catalog-no-agents')
  const agentSelect = panel.getByTestId('next-catalog-create-agent')
  await expect(noAgents.or(agentSelect)).toBeVisible(wait)
  if ((await agentSelect.count()) > 0) {
    const firstValidValue = await agentSelect
      .locator('option')
      .evaluateAll(
        (opts) => opts.map((o) => (o as HTMLOptionElement).value).find((v) => v.length > 0) ?? ''
      )
    expect(firstValidValue.length).toBeGreaterThan(0)
    const roleId = `e2e-role-${Date.now()}`
    await panel.getByTestId('next-catalog-create-id').fill(roleId)
    await panel.getByTestId('next-catalog-create-name').fill('E2E Catalog Role')
    await panel.getByTestId('next-catalog-create-description').fill('Synthetic E2E role')
    await panel.getByTestId('next-catalog-create-prompt').fill('Be concise.')
    await agentSelect.selectOption(firstValidValue)
    await panel.getByTestId('next-catalog-create-submit').click()
    const createdRow = panel.getByTestId('next-catalog-row').filter({ hasText: 'E2E Catalog Role' })
    await expect(createdRow).toBeVisible(wait)
    await expect(panel.getByTestId('next-catalog-detail')).toBeVisible(wait)
    await panel.getByTestId('next-catalog-edit-name').fill('E2E Catalog Role v2')
    await panel.getByTestId('next-catalog-save').click()
    await expect(
      panel.getByTestId('next-catalog-row').filter({ hasText: 'E2E Catalog Role v2' })
    ).toBeVisible(wait)
    await panel.getByTestId('next-catalog-delete').click()
    await panel.getByTestId('next-catalog-confirm-delete').click()
    await expect(
      panel.getByTestId('next-catalog-row').filter({ hasText: 'E2E Catalog Role v2' })
    ).toHaveCount(0, wait)
  } else {
    await expect(noAgents).toBeVisible()
  }

  // Shortcut tab: never exposes create or body editing.
  await panel.getByTestId('next-catalog-tab-shortcut').click()
  await expect(panel.getByTestId('next-catalog-tab-shortcut')).toHaveAttribute(
    'aria-selected',
    'true'
  )
  await expect(panel.getByTestId('next-catalog-new')).toHaveCount(0)
  const scEmpty = panel.locator('[data-testid="next-catalog-empty"][data-kind="shortcut"]')
  const scRows = panel.locator('[data-testid="next-catalog-row"][data-kind="shortcut"]')
  await expect(scEmpty.or(scRows.first())).toBeVisible(wait)
  if ((await scRows.count()) > 0) {
    await scRows.first().getByTestId('next-catalog-details').click()
    await expect(panel.getByTestId('next-catalog-body-readonly')).toBeVisible(wait)
  }

  await dialog.getByTestId('next-catalog-close').click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
}
