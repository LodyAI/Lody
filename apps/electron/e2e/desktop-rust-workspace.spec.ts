import { appendFile, cp, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const fixture = () => import('./e2ee-selfhost-fixture.mts')
const binary =
  process.env.LODY_APP_SERVER_BIN ?? resolve(__dirname, '../../cli-rs/target/debug/lody-app-server')
test.setTimeout(180000)

const bridge = <T>(page: Page, method: string, ...args: unknown[]): Promise<T> =>
  page.evaluate(({ method, args }) => Reflect.get(window, '__LODY_E2E_BRIDGE__')[method](...args), {
    method,
    args
  }) as Promise<T>

const route = (page: Page): string => new URL(page.url()).hash.slice(1).split('?')[0]

test('two windows share sessions, chat and Today through the app server', async () => {
  const { createDesktop } = await fixture()
  const d = await createDesktop({ binary, modules: 'step3' })
  const { testAccount, workspaceId, workspaceSlug } = d.server.readyInfo
  const { email, password, userId } = testAccount
  try {
    await d.launch()
    const log = join(d.box.root, 'console.log')
    d.app.context().on('console', (m) => void appendFile(log, `[${m.type()}] ${m.text()}\n`))
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })
    const login = await d.invoke<{ data: { user: { id: string } } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data.user.id).toBe(userId)
    await d.invoke('auth.setActive', { organizationId: workspaceId })
    await d.page.evaluate(() => localStorage.setItem('lody-language', JSON.stringify('en')))
    await d.page.reload()
    await d.page.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
    await bridge(d.page, 'navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => bridge(d.page, 'getState'), { timeout: 40000 })
      .toMatchObject({ workspaceId, runtimeReady: true })
    await expect.poll(() => bridge(d.page, 'isAgentStoreReady'), { timeout: 20000 }).toBe(true)

    const project = await bridge<{ name: string }>(d.page, 'addLocalProject', d.server.projectDir)
    await bridge(d.page, 'seedCustomAgent', {
      name: 'Desktop Scripted ACP',
      command: process.env.LODY_SCRIPTED_ACP_BIN ?? join(dirname(binary), 'lody-scripted-acp'),
      args: ['--event-log', d.server.acpEventLogPath]
    })
    const pick = d.page.getByRole('button', { name: 'Select a project' })
    if (await pick.isVisible()) {
      await pick.click()
      await d.page.getByPlaceholder('Search projects').fill(project.name)
      await d.page.getByText(project.name, { exact: true }).first().click({ timeout: 5000 })
    }

    const prompt = 'prompt-' + randomUUID()
    const barrier = join(d.box.root, 'hold')
    const composer = (page: Page) => page.locator('[data-keyboard-nav="composer"]')
    const send = async (page: Page, text: string) => {
      await composer(page).fill(text, { timeout: 20000 })
      await page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 15000 })
    }
    await send(d.page, `[MARK:${prompt}] [SCRIPTED:HOLD:${barrier}]`)
    await expect(d.page.getByText('Hold started.', { exact: true })).toBeVisible({ timeout: 30000 })
    const sessionId = route(d.page).split('/').at(-1)!

    const opened = d.app.waitForEvent('window')
    await d.invoke('app.openWindow', { workspace: workspaceSlug, sessionId })
    const second = await opened
    await expect(second.getByText('Hold started.', { exact: true })).toBeVisible({ timeout: 30000 })
    await writeFile(join(barrier, 'release'), 'shared-reply')
    for (const page of [d.page, second]) {
      await expect(page.getByText('Hold released: shared-reply', { exact: false })).toBeVisible({
        timeout: 20000
      })
    }

    const fromSecond = 'from-second-' + randomUUID()
    await send(second, `[MARK:${fromSecond}]`)
    await expect(d.page.getByText(fromSecond, { exact: false }).first()).toBeVisible({
      timeout: 20000
    })

    await bridge(d.page, 'navigate', `/${workspaceSlug}/today`)
    const section = d.page.locator('[data-today-date]').first()
    const note = 'today-' + randomUUID()
    await section.locator('[data-today-bullet]').first().locator('..').click({ timeout: 15000 })
    await section.getByRole('textbox').pressSequentially(note, { timeout: 15000 })
    await section.getByRole('textbox').press('Enter')
    await bridge(second, 'navigate', `/${workspaceSlug}/today`)
    await expect(second.getByText(note, { exact: true })).toBeVisible({ timeout: 20000 })

    // Every window loses its connection; both must come back with the data they showed.
    await d.app.evaluate(({ app }) => {
      const helper = app.getAppMetrics().find((item) => item.name?.includes('app-server-bridge'))
      if (!helper) throw new Error('app-server bridge process not found')
      process.kill(helper.pid)
    })
    const afterDrop = 'after-drop-' + randomUUID()
    await section.getByRole('textbox').last().pressSequentially(afterDrop, { timeout: 30000 })
    await expect(second.getByText(afterDrop, { exact: true })).toBeVisible({ timeout: 40000 })

    await d.close()
    await d.launch()
    await d.page.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
    await bridge(d.page, 'navigate', `/${workspaceSlug}/sessions/${sessionId}`)
    for (const text of [prompt, 'shared-reply', fromSecond])
      await expect(d.page.getByText(text, { exact: false }).first()).toBeVisible({ timeout: 30000 })
    await bridge(d.page, 'navigate', `/${workspaceSlug}/today`)
    for (const text of [note, afterDrop])
      await expect(d.page.getByText(text, { exact: true })).toBeVisible({ timeout: 30000 })
  } catch (error) {
    for (const [index, page] of (d.app?.windows() ?? []).entries())
      await page.screenshot({ path: test.info().outputPath(`window-${index}.png`) }).catch(() => {})
    await cp(join(d.box.dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true })
    await cp(join(d.box.root, 'console.log'), test.info().outputPath('console.log'))
    throw error
  } finally {
    await d.dispose()
  }
})
