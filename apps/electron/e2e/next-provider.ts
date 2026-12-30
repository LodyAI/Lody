import { basename } from 'node:path'
import {
  expect,
  type ElectronApplication,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

/**
 * Verifies the offline blank-workspace setup path inside an already-open Next
 * NewSession form with no preset project or agent:
 * 1. Stubs Electron's folder dialog and adds `repoDir` via `next-new-project-add`.
 * 2. Selects `codex` inside `ProviderSetup`, adds it, and clicks `Use`.
 * 3. Asserts both the added project and `codex` agent are selectable.
 *
 * Never downloads, signs in, sends a message, or accesses the network.
 */
export async function verifyNextProvider(
  page: Page,
  app: ElectronApplication,
  repoDir: string
): Promise<void> {
  const projectSelect = page.getByTestId('next-new-project')
  const agentSelect = page.getByTestId('next-new-agent')
  const projectName = basename(repoDir)

  await expect(projectSelect).toBeVisible({ timeout: 15000 })
  await expect(agentSelect).toBeVisible({ timeout: 15000 })
  await expect(projectSelect).toHaveValue('')
  await expect(agentSelect).toHaveValue('')

  // Stub Electron's native folder picker and restore the original handler afterward.
  await app.evaluate(({ dialog }, targetDir) => {
    const holder = globalThis as typeof globalThis & {
      __lodyPrevShowOpenDialog?: typeof dialog.showOpenDialog
    }
    if (!holder.__lodyPrevShowOpenDialog) {
      holder.__lodyPrevShowOpenDialog = dialog.showOpenDialog.bind(dialog)
    }
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetDir] })
  }, repoDir)

  let addedProjectValue = ''
  try {
    await page.getByTestId('next-new-project-add').click()

    await expect
      .poll(
        async () => {
          const match = await projectSelect.evaluate((el, expectedLabel) => {
            const select = el as HTMLSelectElement
            for (const option of Array.from(select.options)) {
              if (!option.disabled && option.value && option.text.trim() === expectedLabel) {
                return option.value
              }
            }
            return ''
          }, projectName)
          addedProjectValue = match
          return match
        },
        { timeout: 15000 }
      )
      .not.toBe('')

    await expect(projectSelect).toBeEnabled({ timeout: 15000 })
    await projectSelect.selectOption(addedProjectValue)
    await expect(projectSelect).toHaveValue(addedProjectValue)
  } finally {
    await app
      .evaluate(({ dialog }) => {
        const holder = globalThis as typeof globalThis & {
          __lodyPrevShowOpenDialog?: typeof dialog.showOpenDialog
        }
        if (holder.__lodyPrevShowOpenDialog) {
          dialog.showOpenDialog = holder.__lodyPrevShowOpenDialog
          delete holder.__lodyPrevShowOpenDialog
        }
      })
      .catch(() => undefined)
  }

  const providerPanel = page.getByTestId('next-provider')
  await expect(providerPanel).toBeVisible({ timeout: 15000 })

  const providerKind = page.getByTestId('next-provider-kind')
  await expect(providerKind).toBeVisible({ timeout: 15000 })
  await expect(providerKind).toBeEnabled({ timeout: 15000 })
  await providerKind.selectOption('codex')
  await expect(providerKind).toHaveValue('codex')

  const addButton = page.getByTestId('next-provider-add')
  const useButton = page.getByTestId('next-provider-use')
  if (await addButton.isVisible().catch(() => false)) {
    await expect(addButton).toBeEnabled({ timeout: 15000 })
    await addButton.click()
  }

  // Wait for local configuration check to finish without triggering login or downloads.
  await expect(useButton).toBeVisible({ timeout: 20000 })
  await expect(useButton).toBeEnabled({ timeout: 15000 })
  await useButton.click()

  let codexOptionValue = ''
  await expect
    .poll(
      async () => {
        const match = await agentSelect.evaluate((el) => {
          const select = el as HTMLSelectElement
          for (const option of Array.from(select.options)) {
            if (
              !option.disabled &&
              option.value &&
              (/codex/i.test(option.text) || /codex/i.test(option.value))
            ) {
              return option.value
            }
          }
          return ''
        })
        codexOptionValue = match
        return match
      },
      { timeout: 15000 }
    )
    .not.toBe('')

  await expect(agentSelect).toBeEnabled({ timeout: 15000 })
  await agentSelect.selectOption(codexOptionValue)
  await expect(agentSelect).toHaveValue(codexOptionValue)
  await expect(projectSelect).toHaveValue(addedProjectValue)
}
