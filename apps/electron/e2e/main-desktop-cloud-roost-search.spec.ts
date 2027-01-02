import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, type Page, type TestInfo } from '../../../e2e/node_modules/@playwright/test'
import {
  COMPOSER_SELECTOR,
  createCloudAcceptanceFixture,
  type CloudAcceptanceFixture
} from './lib/cloud-fixture.mts'

const SPEC_FILE = 'main-desktop-cloud-roost-search.spec.ts'
const VISIBLE_COMPOSER_SELECTOR = '#chat-prompt:visible, [data-keyboard-nav="composer"]:visible'

test.setTimeout(360000)

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

async function waitForRuntimeReady(p: Page) {
  await p.waitForFunction(
    () =>
      (
        window as unknown as {
          __LODY_E2E_BRIDGE__?: { getState: () => { runtimeReady?: boolean } }
        }
      ).__LODY_E2E_BRIDGE__?.getState().runtimeReady,
    undefined,
    { timeout: 45000 }
  )
}

async function sendAndWaitEcho(p: Page, marker: string) {
  const composer = p.locator(VISIBLE_COMPOSER_SELECTOR).first()
  const sendBtn = p.locator('[data-testid="composer-send"]:visible').first()
  await composer.fill(`[MARK:${marker}]`)
  await expect(sendBtn).toBeEnabled({ timeout: 15000 })
  await sendBtn.click()
  const viewport = p.locator('[data-conversation-scroll-engine]:visible').first()
  await expect(viewport.getByText(`Echo: [MARK:${marker}]`, { exact: false }).first()).toBeVisible({
    timeout: 30000
  })
}

async function searchPaletteForGroup(
  page: Page,
  query: string,
  sessionId: string,
  timeoutMs = 15000
) {
  const paletteInput = page.locator('[role="dialog"] input, input[placeholder*="Search"]').first()
  if (!(await paletteInput.isVisible().catch(() => false))) {
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeVisible({ timeout: 15000 })
    const searchBtn = page.getByRole('button', { name: /^Search$/i }).first()
    if (await searchBtn.isVisible().catch(() => false)) {
      await searchBtn.click()
    } else {
      await page.keyboard.press('ControlOrMeta+k')
    }
    if (!(await paletteInput.isVisible({ timeout: 3000 }).catch(() => false))) {
      await page.keyboard.press('ControlOrMeta+k')
    }
  }
  await expect(paletteInput).toBeVisible({ timeout: 10000 })
  await paletteInput.fill(query)
  const coverage = page.getByTestId('conversation-search-coverage')
  const group = page.getByTestId(`conversation-search-group-${sessionId}`)
  try {
    await expect(group).toBeVisible({ timeout: timeoutMs })
  } catch (err) {
    const covText = await coverage.textContent().catch(() => '<none>')
    const dialogText = await page
      .locator('[role="dialog"], [cmdk-root]')
      .first()
      .textContent()
      .catch(() => '<none>')
    throw new Error(
      `Expected search group ${sessionId} for query ${query}. coverage=${JSON.stringify(covText)} dialog=${JSON.stringify(dialogText?.slice(0, 300))}`,
      { cause: err }
    )
  }
  return group
}

async function signOutAndSignBackIn(d: CloudAcceptanceFixture, roostDbPath: string, p: Page) {
  await d.invoke('auth.signOut')
  await expect
    .poll(() => d.invoke<{ phase?: string }>('auth.getLoginState'), { timeout: 20000 })
    .toMatchObject({ phase: expect.not.stringMatching(/^authenticated$/) })
  await expect.poll(() => existsSync(roostDbPath), { timeout: 10000 }).toBe(false)
  await expect.poll(() => existsSync(`${roostDbPath}-wal`), { timeout: 5000 }).toBe(false)
  await expect.poll(() => existsSync(`${roostDbPath}-shm`), { timeout: 5000 }).toBe(false)

  await d.invoke('auth.signInWithDevEmailPassword', {
    email: d.email,
    password: d.password,
    rememberMe: true
  })
  await d.invoke('auth.setActive', { organizationId: d.workspaceId })
  await d.presetPage({ roost: true })
  await waitForRuntimeReady(p)
  await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
  await expect
    .poll(() => d.bridge('getState'), { timeout: 45000 })
    .toMatchObject({ workspaceId: d.workspaceId, runtimeReady: true })
}

test('roost and legacy loro content search merges in command palette, updates live, survives restart, and clears on disable', async ({}, testInfo: TestInfo) => {
  const d = await createCloudAcceptanceFixture({
    testInfo,
    specFile: SPEC_FILE,
    showWindow: process.env.LODY_E2E_SHOW_WINDOW === '1'
  })
  const roostDbPath = join(
    d.dataDir,
    'native-repo',
    'v1',
    'roost-search',
    `${Buffer.from(d.workspaceId).toString('hex')}.db`
  )
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: false })
    await d.configure({ scriptedAcpArgs: ['--behave', 'next-options'] })
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })

    // 1. Create a legacy `loro` session with distinctive body text.
    const loroToken = d.rng.token('LOROBODY')
    await sendAndWaitEcho(page, loroToken)
    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const loroSessionId = routePath(page).split('/').at(-1)!

    // 2. Switch to Roost mode and create a Roost session with distinctive body text.
    await d.presetPage({ roost: true })
    await waitForRuntimeReady(page)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })

    const roostToken = d.rng.token('ROOSTBODY')
    await sendAndWaitEcho(page, roostToken)
    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const roostSessionId = routePath(page).split('/').at(-1)!
    expect(roostSessionId).not.toBe(loroSessionId)

    // 3. CommandPalette finds Roost body content (background index builds & populates DB).
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    const roostGroup = await searchPaletteForGroup(page, roostToken, roostSessionId, 20000)
    expect(existsSync(roostDbPath)).toBe(true)
    await roostGroup.locator('[cmdk-item]').first().click()
    await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${roostSessionId}(?:\\?.*)?$`, 'u'), {
      timeout: 20000
    })
    await expect(
      page
        .locator('[data-conversation-scroll-engine]:visible')
        .first()
        .getByText(roostToken, {
          exact: false
        })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await page.keyboard.press('Escape')

    // 4. CommandPalette finds legacy `loro` body content and opens it.
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    const loroGroup = await searchPaletteForGroup(page, loroToken, loroSessionId, 20000)
    await loroGroup.locator('[cmdk-item]').first().click()
    await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${loroSessionId}(?:\\?.*)?$`, 'u'), {
      timeout: 20000
    })
    await expect(
      page
        .locator('[data-conversation-scroll-engine]:visible')
        .first()
        .getByText(loroToken, {
          exact: false
        })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await page.keyboard.press('Escape')

    // 5. Sending a new message in Roost session becomes searchable within seconds.
    await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${roostSessionId}`)
    await expect(page.locator(VISIBLE_COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
    const liveToken = d.rng.token('ROOSTLIVE')
    await sendAndWaitEcho(page, liveToken)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await searchPaletteForGroup(page, liveToken, roostSessionId, 12000)
    await page.keyboard.press('Escape')

    // 6. Cold restart keeps indexed Roost content searchable.
    await d.closeApp()
    const page2 = await d.launch()
    await waitForRuntimeReady(page2)
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await searchPaletteForGroup(page2, roostToken, roostSessionId, 20000)
    await page2.keyboard.press('Escape')

    // 7. Sign out removes local Roost index files; signing back in rebuilds and searches again.
    await signOutAndSignBackIn(d, roostDbPath, page2)
    await searchPaletteForGroup(page2, roostToken, roostSessionId, 25000)
    expect(existsSync(roostDbPath)).toBe(true)
    await page2.keyboard.press('Escape')

    // 8. Turning off Conversation Content Search deletes the local Roost index file.
    await d.bridge('navigate', `/${d.workspaceSlug}/settings/preferences`)
    const toggle = page2.locator('#conversation-search-toggle')
    await expect(toggle).toBeVisible({ timeout: 15000 })
    await expect(toggle).toBeChecked({ timeout: 10000 })
    await toggle.click()
    await expect(toggle).not.toBeChecked({ timeout: 10000 })
    await expect.poll(() => existsSync(roostDbPath), { timeout: 10000 }).toBe(false)
    await expect.poll(() => existsSync(`${roostDbPath}-wal`), { timeout: 5000 }).toBe(false)
    await expect.poll(() => existsSync(`${roostDbPath}-shm`), { timeout: 5000 }).toBe(false)
    expect(d.pageErrors).toEqual([])
  } catch (err) {
    failed = true
    await d.saveFailureArtifacts('roost-search-failure', err)
    throw err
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
