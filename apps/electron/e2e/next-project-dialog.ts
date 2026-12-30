import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  expect,
  type ConsoleMessage,
  type ElectronApplication,
  type Locator,
  type Page
} from '../../../e2e/node_modules/@playwright/test'

const execFileAsync = promisify(execFile)

interface OpenDialogAnswer {
  canceled: boolean
  filePaths: string[]
}

const DIALOG_STATE_KEYS = {
  original: '__lodyNextOrigShowOpenDialog',
  calls: '__lodyNextShowOpenDialogCalls'
} as const

async function createSyntheticRepo(tmpRoot: string): Promise<{ dir: string; name: string }> {
  const name = 'dialog-repo-' + randomUUID().slice(0, 8)
  const dir = join(tmpRoot, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'README.md'), `# ${name}\n`, 'utf8')
  await execFileAsync('git', ['init', dir])
  return { dir, name }
}

async function setOpenDialogAnswer(
  app: ElectronApplication,
  answer: OpenDialogAnswer
): Promise<void> {
  await app.evaluate(
    ({ dialog }, payload) => {
      const store = globalThis as Record<string, unknown>
      if (!store[payload.originalKey]) {
        store[payload.originalKey] = dialog.showOpenDialog
      }
      if (!Array.isArray(store[payload.callsKey])) {
        store[payload.callsKey] = []
      }
      dialog.showOpenDialog = async (...args: unknown[]) => {
        const opts = (args.length > 1 ? args[1] : args[0]) as Electron.OpenDialogOptions | undefined
        ;(store[payload.callsKey] as unknown[]).push({
          properties: opts?.properties ?? [],
          hasTitle: Boolean(opts?.title)
        })
        return payload.answer
      }
    },
    {
      originalKey: DIALOG_STATE_KEYS.original,
      callsKey: DIALOG_STATE_KEYS.calls,
      answer
    }
  )
}

async function getOpenDialogCallCount(app: ElectronApplication): Promise<number> {
  return app.evaluate((_, callsKey) => {
    const store = globalThis as Record<string, unknown>
    return Array.isArray(store[callsKey]) ? store[callsKey].length : 0
  }, DIALOG_STATE_KEYS.calls)
}

async function restoreOpenDialog(app: ElectronApplication): Promise<void> {
  await app.evaluate(
    ({ dialog }, keys) => {
      const store = globalThis as Record<string, unknown>
      const original = store[keys.originalKey]
      if (typeof original === 'function') {
        dialog.showOpenDialog = original as typeof dialog.showOpenDialog
      }
      delete store[keys.originalKey]
      delete store[keys.callsKey]
    },
    {
      originalKey: DIALOG_STATE_KEYS.original,
      callsKey: DIALOG_STATE_KEYS.calls
    }
  )
}

async function countNameOccurrences(
  panel: Locator,
  name: string,
  excludeAlerts = false
): Promise<number> {
  return panel.evaluate(
    (root, payload) => {
      const parts: string[] = []
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      while (walker.nextNode()) {
        const node = walker.currentNode
        if (payload.excludeAlerts && node.parentElement?.closest('[role="alert"]')) continue
        if (node.textContent) parts.push(node.textContent)
      }
      const joined = parts.join('\n')
      return joined.split(payload.name).length - 1
    },
    { name, excludeAlerts }
  )
}

async function assertNoPathLeak(panel: Locator, forbiddenPaths: string[]): Promise<void> {
  const leaks = await panel.evaluate((root, paths) => {
    const found = new Set<string>()
    const check = (value: string | null | undefined) => {
      if (!value) return
      for (const path of paths) {
        if (value.includes(path)) found.add(path)
      }
    }
    check(root.textContent)
    for (const el of [root, ...root.querySelectorAll('*')]) {
      for (const attr of el.attributes) check(attr.value)
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) check(el.value)
      if (el instanceof HTMLSelectElement) check(el.value)
    }
    return [...found]
  }, forbiddenPaths)
  expect(leaks, 'UI must not receive local filesystem paths').toEqual([])
}

/**
 * Verifies the trusted native project chooser inside an already-opened
 * `next-projects-panel` using an Electron `dialog.showOpenDialog` test double:
 * cancel, add, duplicate add, and failing invalid path never leak paths or
 * pollute project state, and the original dialog method is always restored.
 */
export async function verifyNextProjectDialog(
  page: Page,
  app: ElectronApplication,
  tmpRoot: string
): Promise<void> {
  const { dir: projectDir, name: projectName } = await createSyntheticRepo(tmpRoot)
  const missingName = 'missing-repo-' + randomUUID().slice(0, 8)
  const missingDir = join(tmpRoot, missingName)
  const forbiddenPaths = [projectDir, missingDir]

  const panel = page.getByTestId('next-projects-panel')
  const addButton = panel.getByTestId('next-projects-add')
  await expect(panel).toBeVisible({ timeout: 15000 })
  await expect(addButton).toBeEnabled({ timeout: 15000 })
  expect(await countNameOccurrences(panel, projectName)).toBe(0)

  const leakedConsole: string[] = []
  const onConsole = (msg: ConsoleMessage) => {
    const text = msg.text()
    for (const path of forbiddenPaths) {
      if (text.includes(path)) leakedConsole.push(path)
    }
  }
  page.on('console', onConsole)

  const clickAndWaitDialog = async (answer: OpenDialogAnswer) => {
    const before = await getOpenDialogCallCount(app)
    await setOpenDialogAnswer(app, answer)
    await addButton.click()
    await expect.poll(() => getOpenDialogCallCount(app), { timeout: 15000 }).toBe(before + 1)
    await expect(addButton).toBeEnabled({ timeout: 15000 })
  }

  try {
    // 1. Cancel leaves the panel unchanged and never leaks a path.
    await clickAndWaitDialog({ canceled: true, filePaths: [] })
    expect(await countNameOccurrences(panel, projectName)).toBe(0)
    await assertNoPathLeak(panel, forbiddenPaths)

    // 2. Selecting a valid temporary git directory adds the project once without exposing its path.
    await clickAndWaitDialog({ canceled: false, filePaths: [projectDir] })
    await expect
      .poll(() => countNameOccurrences(panel, projectName, true), { timeout: 15000 })
      .toBe(1)
    await assertNoPathLeak(panel, forbiddenPaths)

    // 3. Selecting the same directory again must not create a duplicate row.
    await clickAndWaitDialog({ canceled: false, filePaths: [projectDir] })
    expect(await countNameOccurrences(panel, projectName, true)).toBe(1)
    await assertNoPathLeak(panel, forbiddenPaths)

    // 4. Selecting a non-existent directory must fail cleanly without polluting list items or leaking paths.
    await clickAndWaitDialog({ canceled: false, filePaths: [missingDir] })
    expect(await countNameOccurrences(panel, projectName, true)).toBe(1)
    expect(await countNameOccurrences(panel, missingName, true)).toBe(0)
    await assertNoPathLeak(panel, forbiddenPaths)

    expect(leakedConsole, 'Renderer console must not receive local filesystem paths').toEqual([])
  } finally {
    page.off('console', onConsole)
    await restoreOpenDialog(app)
  }
}
