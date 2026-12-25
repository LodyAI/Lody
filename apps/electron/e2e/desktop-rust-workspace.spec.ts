import { appendFile, cp, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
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

for (const roost of [false, true])
  test(`two windows share sessions, ${roost ? 'Roost' : 'Loro'} chat and Today through the app server`, async () => {
    const { createDesktop } = await fixture()
    const d = await createDesktop({ binary })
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
      await d.presetPage({ roost })
      await d.page.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
      await bridge(d.page, 'navigate', `/${workspaceSlug}/chat`)
      await expect
        .poll(() => bridge(d.page, 'getState'), { timeout: 40000 })
        .toMatchObject({ workspaceId, runtimeReady: true })
      await d.configure()

      const prompt = 'prompt-' + randomUUID()
      const barrier = join(d.box.root, 'hold')
      const composer = (page: Page) => page.locator('[data-keyboard-nav="composer"]')
      const send = async (page: Page, text: string) => {
        await composer(page).fill(text, { timeout: 20000 })
        await page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 15000 })
      }
      await send(d.page, `[MARK:${prompt}] [SCRIPTED:HOLD:${barrier}]`)
      await expect(d.page.getByText('Hold started.', { exact: true })).toBeVisible({
        timeout: 30000
      })
      const sessionId = route(d.page).split('/').at(-1)!

      const opened = d.app.waitForEvent('window')
      await d.invoke('app.openWindow', { workspace: workspaceSlug, sessionId })
      const second = await opened
      await expect(second.getByText('Hold started.', { exact: true })).toBeVisible({
        timeout: 30000
      })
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

      // Clearing a field, as moving a snoozed conversation back to Focus does.
      const docId = 'session-' + sessionId
      const meta = 'nativeWorkspaceMeta.'
      for (const snoozedUntil of [Date.now() + 3600000, undefined]) {
        const command = { kind: 'upsert-doc', docId, patch: { snoozedUntil } }
        await d.invoke(meta + 'commit', { workspaceId, command })
        const observationId = randomUUID()
        const { docs } = await d.invoke<{
          docs: { docId: string; meta: Record<string, unknown> }[]
        }>(meta + 'open', { workspaceId, observationId })
        await d.invoke(meta + 'release', { workspaceId, observationId })
        expect(docs.find((doc) => doc.docId === docId)?.meta.snoozedUntil).toBe(snoozedUntil)
      }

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
        await expect(d.page.getByText(text, { exact: false }).first()).toBeVisible({
          timeout: 30000
        })
      await bridge(d.page, 'navigate', `/${workspaceSlug}/today`)
      for (const text of [note, afterDrop])
        await expect(d.page.getByText(text, { exact: true })).toBeVisible({ timeout: 30000 })
    } catch (error) {
      for (const [index, page] of (d.app?.windows() ?? []).entries())
        await page
          .screenshot({ path: test.info().outputPath(`window-${index}.png`) })
          .catch(() => {})
      await cp(join(d.box.dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true })
      await cp(join(d.box.root, 'console.log'), test.info().outputPath('console.log'))
      throw error
    } finally {
      await d.dispose()
    }
  })
