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

const sendPrompt = async (page: Page, text: string) => {
  await page.locator('[data-keyboard-nav="composer"]').fill(text, { timeout: 20000 })
  await page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 15000 })
}

const saveFailureArtifacts = async (
  d: { app?: { windows(): Page[] }; box: { dataDir: string; root: string } },
  prefix: string
) => {
  for (const [index, page] of (d.app?.windows() ?? []).entries())
    await page
      .screenshot({ path: test.info().outputPath(`${prefix}-${index}.png`) })
      .catch(() => {})
  await cp(join(d.box.dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true }).catch(
    () => {}
  )
  await cp(join(d.box.root, 'console.log'), test.info().outputPath('console.log')).catch(() => {})
}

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
      await sendPrompt(d.page, `[MARK:${prompt}] [SCRIPTED:HOLD:${barrier}]`)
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
      await sendPrompt(second, `[MARK:${fromSecond}]`)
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
      await saveFailureArtifacts(d, 'window')
      throw error
    } finally {
      await d.dispose()
    }
  })

test('switching a signed-in cloud workspace to the Rust engine stays on that cloud workspace and keeps chatting', async () => {
  const { createDesktop } = await fixture()
  const d = await createDesktop({ binary })
  const { testAccount, workspaceId, workspaceSlug } = d.server.readyInfo
  const { email, password, userId } = testAccount
  try {
    // 1. Start in legacy (non-Rust-engine) cloud desktop mode and use the cloud workspace.
    await d.launch({ appServer: null })
    const log = join(d.box.root, 'console.log')
    d.app.context().on('console', (m) => void appendFile(log, `[${m.type()}] ${m.text()}\n`))
    const login = await d.invoke<{ data: { user: { id: string } } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data.user.id).toBe(userId)
    await d.invoke('auth.setActive', { organizationId: workspaceId })
    await d.presetPage({ roost: false })
    await d.page.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
    await bridge(d.page, 'navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => bridge(d.page, 'getState'), { timeout: 40000 })
      .toMatchObject({ workspaceId, runtimeReady: true })
    await d.configure()

    const beforeCutover = 'before-cutover-' + randomUUID()
    const beforeReply = 'reply-before-' + randomUUID()
    await sendPrompt(d.page, `[MARK:${beforeCutover}] [SCRIPTED:REPLY:${beforeReply}]`)
    await expect(d.page.getByText(beforeReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    const sessionId = route(d.page).split('/').at(-1)!

    // Reproduce the real-world Desktop state where Electron main holds the signed-in cookie
    // while renderer localStorage lacks `lody_auth_token`.
    await d.page.evaluate(() => {
      localStorage.removeItem('lody_auth_token')
    })

    // 2. Restart with the Rust engine enabled: must boot directly into cloud mode and
    //    reconnect to the same cloud workspace without getting stuck on local_workspace_starting.
    await d.close()
    await d.launch({ appServer: { binary } })
    d.app.context().on('console', (m) => void appendFile(log, `[${m.type()}] ${m.text()}\n`))
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    // Do NOT manually navigate: the app must land on the existing cloud workspace automatically.
    await expect
      .poll(
        async () => {
          const state = await bridge<{ workspaceId?: string; runtimeReady?: boolean } | undefined>(
            d.page,
            'getState'
          ).catch(() => undefined)
          return {
            path: route(d.page),
            workspaceId: state?.workspaceId ?? null,
            runtimeReady: state?.runtimeReady === true
          }
        },
        { timeout: 40000 }
      )
      .toEqual({
        path: `/${workspaceSlug}/chat`,
        workspaceId,
        runtimeReady: true
      })

    // The prior conversation syncs back from cloud and the user can continue chatting in it.
    await bridge(d.page, 'navigate', `/${workspaceSlug}/sessions/${sessionId}`)
    await expect(d.page.getByText(beforeReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    const afterCutover = 'after-cutover-' + randomUUID()
    const afterReply = 'reply-after-' + randomUUID()
    await sendPrompt(d.page, `[MARK:${afterCutover}] [SCRIPTED:REPLY:${afterReply}]`)
    await expect(d.page.getByText(afterReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
  } catch (error) {
    await saveFailureArtifacts(d, 'cutover-window')
    throw error
  } finally {
    await d.dispose()
  }
})
