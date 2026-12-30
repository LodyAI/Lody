import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

/** Run on an idle seeded conversation bound to the sample-repo fixture. */
export async function checkNextWorkspaceTools(page: Page) {
  const dialog = page.getByTestId('next-workspace-tool')
  const open = async (tool: 'projects' | 'agents' | 'files', panelId: string) => {
    await page.getByTestId(`next-tool-${tool}`).click()
    await expect(dialog).toBeVisible()
    await expect(dialog).toHaveAttribute('data-tool', tool)
    const panel = dialog.getByTestId(panelId)
    await expect(panel).toBeVisible()
    // Electron keeps these test windows hidden. Check focus in their own document.
    await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    return panel
  }
  const closed = async (tool: 'projects' | 'agents' | 'files') => {
    await expect(dialog).toHaveCount(0)
    const trigger = page.getByTestId(`next-tool-${tool}`)
    await expect.poll(() => trigger.evaluate((el) => document.activeElement === el)).toBe(true)
  }

  const draft = await page.getByTestId('next-input').inputValue()
  const projects = await open('projects', 'next-projects-panel')
  const repo = projects.locator('.nxp-list').getByText('sample-repo', { exact: true })
  await repo.click()
  await expect(projects.locator('.nxp-detail-name')).toHaveText('sample-repo')
  await expect(projects.locator('.nxp-kv')).toContainText('main')
  // The first Escape belongs to project details.
  await projects.locator('.nxp-detail-head button').focus()
  await page.keyboard.press('Escape')
  await expect(repo).toBeVisible()
  await page.keyboard.press('Escape')
  await closed('projects')

  const agents = await open('agents', 'nx-agents-panel')
  const agent = agents.getByTestId('nx-ag-item-cfg-next-scripted-acp')
  await expect(agent).toContainText('Scripted ACP')
  await expect(agent).toContainText('scripted-conformance')
  await page.keyboard.press('ArrowDown')
  await agents.getByRole('button', { name: /^(Close|关闭)$/ }).click()
  await closed('agents')

  const files = await open('files', 'next-files-panel')
  await files.getByText('README.md', { exact: true }).click()
  const editor = files.getByTestId('next-files-editor')
  await expect(editor).toHaveValue('# Parity Fixture Repo\n')
  if (await editor.isEditable()) {
    // Never save. Both Escape and the visible close button must respect the draft.
    await editor.fill('Unsaved fixture edit')
    await page.keyboard.press('Escape')
    await files.getByRole('button', { name: /^(Keep editing|继续编辑)$/ }).click()
    await expect(editor).toHaveValue('Unsaved fixture edit')
    await files.getByTestId('next-files-close').click()
    await files.getByRole('button', { name: /^(Discard|放弃修改)$/ }).click()
  } else {
    await page.keyboard.press('Escape')
  }
  await closed('files')
  await expect(page.getByTestId('next-input')).toHaveValue(draft)
}
