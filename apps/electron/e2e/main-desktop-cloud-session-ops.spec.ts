import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect, type Page } from '../../../e2e/node_modules/@playwright/test'
import {
  COMPOSER_SELECTOR,
  closeDesktopApp,
  createCloudAcceptanceFixture,
  type CloudAcceptanceFixture
} from './lib/cloud-fixture.mts'
import { observeAbsenceWindow } from './lib/diagnostics.mts'

const SPEC_FILE = 'main-desktop-cloud-session-ops.spec.ts'

test.setTimeout(240000)

interface TraceRecord {
  target?: unknown
  message?: unknown
  method?: unknown
  error_code?: unknown
  code?: unknown
  query?: { kind?: unknown }
  fields?: Record<string, unknown>
}

function parseTraceRecords(lines: string[]): TraceRecord[] {
  const records: TraceRecord[] = []
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as TraceRecord
      if (parsed && typeof parsed === 'object') records.push(parsed)
    } catch {
      // Ignore partial or non-JSON log lines.
    }
  }
  return records
}

async function readDaemonTrace(dataDir: string): Promise<string[]> {
  const root = join(dataDir, 'logs')
  if (!existsSync(root)) return []
  const files = (await readdir(root)).filter((name) => /^daemon-.*\.jsonl$/.test(name)).sort()
  const contents = await Promise.all(files.map((name) => readFile(join(root, name), 'utf8')))
  return contents.join('').split('\n').filter(Boolean)
}

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

async function navigateToSession(page: Page, d: CloudAcceptanceFixture, sessionId: string) {
  await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${sessionId}`)
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 30000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
}

test('main desktop cloud session ops: startup health, model switch, draft restart, search, new tab, and delete', async ({}, testInfo) => {
  const d = await createCloudAcceptanceFixture({
    testInfo,
    specFile: SPEC_FILE,
    showWindow: process.env.LODY_E2E_SHOW_WINDOW === '1'
  })
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: true })
    const { projectName } = await d.configure({ scriptedAcpArgs: ['--behave', 'next-options'] })

    // 1. Startup console & view/watch audit: observe idle window to catch spurious errors or watch storms.
    await observeAbsenceWindow(
      2000,
      'audit startup console and view/watch RPC counts after workspace load',
      (ev) => d.recordBackendEvent(ev.stage, ev.detail)
    )
    const startupConsole = d.consoleLines.join('\n')
    const interestingConsole = d.consoleLines.filter((l) =>
      /invalid_payload|sharing review|reading 'conflict'|view\/watch|cloudMachines|inbox\.listMine|unsupported/i.test(
        l
      )
    )
    console.log('[session-ops] interesting console lines:', JSON.stringify(interestingConsole))
    expect(startupConsole).not.toContain('Failed to reconcile sharing review')
    expect(startupConsole).not.toContain("reading 'conflict'")
    expect(startupConsole).not.toContain('convex.cloudMachines.listReadyForWorkspace')
    expect(startupConsole).not.toContain('convex.inbox.listMine')

    const startupTrace = parseTraceRecords(await readDaemonTrace(d.dataDir))
    const watchCounts: Record<string, number> = {}
    const watchErrors: Record<string, number> = {}
    const allRpcCounts: Record<string, number> = {}
    for (const rec of startupTrace) {
      const fields = rec.fields ?? {}
      const method =
        typeof rec.method === 'string'
          ? rec.method
          : typeof fields.method === 'string'
            ? fields.method
            : ''
      if (
        (rec.message === 'rpc completed' ||
          rec.message === 'slow rpc completed' ||
          rec.message === 'rpc failed') &&
        method
      ) {
        const rpcKey = `${method}:${rec.message === 'rpc failed' ? 'err' : 'ok'}`
        allRpcCounts[rpcKey] = (allRpcCounts[rpcKey] ?? 0) + 1
      }
      if (
        (rec.message === 'rpc completed' ||
          rec.message === 'slow rpc completed' ||
          rec.message === 'rpc failed') &&
        method === 'view/watch'
      ) {
        const statusKey =
          rec.message === 'rpc failed'
            ? `err:${String(fields.error_code ?? rec.error_code ?? 'unknown')}`
            : 'ok'
        watchCounts[statusKey] = (watchCounts[statusKey] ?? 0) + 1
        if (rec.message === 'rpc failed') {
          const summary = String(fields.error ?? fields.error_class ?? 'unknown')
          watchErrors[summary] = (watchErrors[summary] ?? 0) + 1
        }
      }
    }
    console.log('[session-ops] startup all RPC counts:', JSON.stringify(allRpcCounts))
    console.log('[session-ops] startup view/watch counts:', JSON.stringify(watchCounts))
    console.log('[session-ops] startup view/watch errors:', JSON.stringify(watchErrors))
    const totalStartupWatches = Object.values(watchCounts).reduce((a, b) => a + b, 0)
    expect(totalStartupWatches).toBeLessThan(30)
    expect(watchCounts['err:-32005'] ?? 0).toBeLessThanOrEqual(5)

    // 2. Create a Roost session and wait for first reply.
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendButton = page.getByTestId('composer-send')
    const firstToken = d.rng.token('ops-first')
    await composer.fill(`[MARK:${firstToken}]`)
    await expect(sendButton).toBeEnabled({ timeout: 15000 })
    d.recordUiEvent('ui_send_click', { marker: firstToken })
    await sendButton.click()

    await d.waitFor(
      `route to transition to created session for marker=${firstToken}`,
      () => new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u').test(routePath(page)),
      { timeoutMs: 30000 }
    )
    const roostSessionId = routePath(page).split('/').at(-1)!

    const viewport = page.locator('[data-conversation-scroll-engine]')
    await d.waitFor(
      `UI reply visible for marker=${firstToken}`,
      () =>
        viewport
          .getByText(`Echo: [MARK:${firstToken}]`, { exact: false })
          .first()
          .isVisible()
          .catch(() => false),
      { timeoutMs: 30000 }
    )
    d.recordUiEvent('ui_reply_visible', { sessionId: roostSessionId, marker: firstToken })

    // 3. Switch model (Scripted Standard -> Scripted Quick) and config option (Normal -> Brief)
    // inside the desktop run-configuration menu (`[data-testid="run-config-trigger"]`).
    const runConfigTrigger = page.getByTestId('run-config-trigger')
    await expect(runConfigTrigger).toBeVisible({ timeout: 10000 })
    await runConfigTrigger.click()
    const runConfigMenu = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .first()
    await expect(runConfigMenu).toBeVisible({ timeout: 8000 })
    const menuContent = await runConfigMenu
      .textContent({ timeout: 5000 })
      .catch(() => '(no menu text)')
    console.log('[session-ops] run-config menu text:', JSON.stringify(menuContent))

    const standardItem = runConfigMenu.getByText('Scripted Standard', { exact: false }).first()
    await expect(standardItem).toBeVisible({ timeout: 8000 })
    await standardItem.click()
    const quickOption = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .getByText('Scripted Quick', { exact: true })
      .first()
    await expect(quickOption).toBeVisible({ timeout: 8000 })
    await quickOption.click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    console.log('[session-ops] model switched: Scripted Standard -> Scripted Quick')
    await runConfigTrigger.click()
    await expect(runConfigMenu).toBeVisible({ timeout: 8000 })
    const normalItem = runConfigMenu.getByText('Normal', { exact: true }).first()
    await expect(normalItem).toBeVisible({ timeout: 8000 })
    await normalItem.hover()
    await normalItem.click()
    const briefOption = page
      .getByRole('menuitemradio', { name: 'Brief' })
      .or(
        page
          .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
          .getByText('Brief', { exact: true })
      )
      .first()
    await expect(briefOption).toBeVisible({ timeout: 8000 })
    await briefOption.click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await runConfigTrigger.click()
    await expect(
      page.locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]').first()
    ).toContainText('Brief', { timeout: 5000 })
    console.log('[session-ops] config option switched and persisted: Normal -> Brief')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    // 4. Draft persistence across cold restart.
    const draftText = d.rng.token('persist-draft')
    await composer.fill(draftText)
    // Wait for debounced draft persistence before closing Electron.
    await observeAbsenceWindow(
      800,
      'allow debounced draft autosave to flush before cold restart',
      (ev) => d.recordBackendEvent(ev.stage, ev.detail)
    )

    await closeDesktopApp(d.app!)
    d.app = undefined

    const page2 = await d.launch()
    await d.waitFor(
      'renderer runtimeReady after cold restart',
      () =>
        page2.evaluate(() =>
          Boolean(
            (
              window as unknown as {
                __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
              }
            ).__LODY_E2E_BRIDGE__?.getState().runtimeReady
          )
        ),
      { timeoutMs: 45000 }
    )
    await navigateToSession(page2, d, roostSessionId)
    const composer2 = page2.locator(COMPOSER_SELECTOR).first()
    const draftValueAfterRestart = await composer2.inputValue().catch(() => composer2.textContent())
    console.log('[session-ops] draft after restart:', JSON.stringify(draftValueAfterRestart))
    expect(draftValueAfterRestart ?? '').toContain(draftText)
    await composer2.fill('')

    // 5. Search (CommandPalette) finds the Roost session by title.
    await page2.keyboard.press('ControlOrMeta+k')
    const paletteInput = page2
      .locator('[role="dialog"] input, input[placeholder*="Search"]')
      .first()
    await expect(paletteInput).toBeVisible({ timeout: 10000 })
    await paletteInput.fill('Synthetic Session Title')
    await expect(
      page2
        .locator('[role="dialog"], [cmdk-root]')
        .getByText('Synthetic Session Title', { exact: false })
        .first()
    ).toBeVisible({ timeout: 10000 })
    await page2.keyboard.press('Escape')

    // 6. New tab inside the Roost session.
    const newTabBtn = page2.getByRole('button', { name: 'New Tab', exact: true }).first()
    await expect(newTabBtn).toBeVisible({ timeout: 10000 })
    const tabCountBefore = await page2.locator('[role="tab"]').count()
    await newTabBtn.click()
    await d.waitFor(
      `tab count to increase beyond ${tabCountBefore}`,
      async () => (await page2.locator('[role="tab"]').count()) > tabCountBefore,
      { timeoutMs: 10000 }
    )
    const tabCountAfter = await page2.locator('[role="tab"]').count()
    console.log('[session-ops] new tab created:', tabCountBefore, '->', tabCountAfter)

    // 6b. Check Fork / sub-session menu availability on the Roost session.
    await page2.locator('[role="tab"]').first().click()
    const forkBtn = page2.getByRole('button', { name: 'Fork session', exact: true }).first()
    const forkVisible = await forkBtn.isVisible().catch(() => false)
    console.log('[session-ops] fork session button visible:', forkVisible)
    if (forkVisible) {
      await forkBtn.click()
      const forkMenuText = await page2
        .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
        .first()
        .textContent({ timeout: 5000 })
        .catch(() => '(no fork menu)')
      console.log('[session-ops] fork menu text:', JSON.stringify(forkMenuText))
      await page2.keyboard.press('Escape')
    }

    // 7. Archive via sidebar context menu and Delete permanently in Archive view.
    const projectGroup = page2
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    const sessionRow = projectGroup.getByText('Synthetic Session Title', { exact: false }).first()
    await expect(sessionRow).toBeVisible({ timeout: 20000 })
    await sessionRow.click({ button: 'right' })
    const archiveMenuItem = page2.getByRole('menuitem', { name: /Archive/i }).first()
    await expect(archiveMenuItem).toBeVisible({ timeout: 5000 })
    await archiveMenuItem.click()
    await expect(sessionRow).toHaveCount(0, { timeout: 15000 })

    await d.bridge('navigate', `/${d.workspaceSlug}/archive`)
    const archivedRow = page2.getByText('Synthetic Session Title', { exact: false }).first()
    await expect(archivedRow).toBeVisible({ timeout: 15000 })
    const deleteBtn = page2.locator('button[aria-label="Delete permanently"]').first()
    await expect(deleteBtn).toBeVisible({ timeout: 10000 })
    await deleteBtn.click()
    const confirmDelete = page2.getByRole('button', { name: /Delete/i }).last()
    if (await confirmDelete.isVisible().catch(() => false)) {
      await confirmDelete.click()
    }
    await expect(page2.getByText('Synthetic Session Title', { exact: false })).toHaveCount(0, {
      timeout: 15000
    })

    // Final check: zero uncaught errors & zero target warnings.
    expect(d.pageErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('session-ops-failure', error)
    throw error
  } finally {
    const { strayPids } = await d.dispose(failed)
    if (!failed) {
      expect(
        strayPids,
        `Stray processes remained after teardown: ${JSON.stringify(strayPids)}`
      ).toEqual([])
    }
  }
})
