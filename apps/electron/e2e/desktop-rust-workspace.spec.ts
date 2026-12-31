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

test('switching a signed-in cloud workspace with all experimental flags to the Rust engine preserves active workspace, chat, Today, and sign-out/local/sign-in', async () => {
  test.setTimeout(240000)
  const { createDesktop } = await fixture()
  const d = await createDesktop({ binary })
  const {
    convexUrl,
    testAccount,
    workspaceId: firstWorkspaceId,
    workspaceSlug: firstSlug
  } = d.server.readyInfo
  const { email, password, userId } = testAccount
  const deniedErrors: string[] = []
  const watchConsole = (log: string) => {
    d.app.context().on('console', (m) => {
      const text = m.text()
      if (text.includes('native_meta_scope_denied')) deniedErrors.push(text)
      void appendFile(log, `[${m.type()}] ${text}\n`)
    })
  }
  const waitForReadyWorkspace = async (matches: (id: string) => boolean): Promise<string> => {
    let resolvedId = ''
    await expect
      .poll(
        async () => {
          const state = await bridge<{ workspaceId?: string; runtimeReady?: boolean } | undefined>(
            d.page,
            'getState'
          ).catch(() => undefined)
          resolvedId = state?.workspaceId ?? ''
          return state?.runtimeReady === true && matches(resolvedId)
        },
        { timeout: 40000 }
      )
      .toBe(true)
    return resolvedId
  }
  try {
    // 1. Start in legacy (non-Rust-engine) cloud desktop mode and sign in.
    await d.launch({ appServer: null })
    const log = join(d.box.root, 'console.log')
    watchConsole(log)
    const login = await d.invoke<{ data: { user: { id: string }; token: string } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data.user.id).toBe(userId)

    // Create a second cloud workspace, then reset the server's activeOrganization back to the
    // first workspace so we prove cutover lands on the user's actual active workspace slug
    // rather than Better Auth's stale activeOrganization.
    const secondSlug = 'second-cloud-' + randomUUID().slice(0, 6)
    const createOrgRes = await fetch(`${convexUrl}/api/auth/organization/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${login.data.token}`
      },
      body: JSON.stringify({ name: 'Second Cloud Workspace', slug: secondSlug })
    })
    expect(createOrgRes.ok).toBe(true)
    const secondOrg = (await createOrgRes.json()) as { id: string; slug: string }
    expect(secondOrg.slug).toBe(secondSlug)
    const resetActiveRes = await fetch(`${convexUrl}/api/auth/organization/set-active`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${login.data.token}`
      },
      body: JSON.stringify({ organizationId: firstWorkspaceId })
    })
    expect(resetActiveRes.ok).toBe(true)

    // Enable every experimental and beta switch alongside the Rust engine.
    await d.page.evaluate(() => {
      localStorage.setItem('lody-language', JSON.stringify('en'))
      for (const key of [
        'lody-developer-mode-enabled',
        'lody-experimental-features-enabled',
        'lody-bot-mode-beta-enabled',
        'lody-roost-history-enabled',
        'lody-e2ee-workspace-creation-enabled',
        'lody-inbox-beta-enabled',
        'lody-internal-extensions-beta-enabled',
        'lody-agent-beta-enabled',
        'lody-cloud-machines-beta-enabled',
        'lody-rust-daemon-beta-enabled',
        'lody-semantic-shortcuts-beta-enabled'
      ]) {
        localStorage.setItem(key, 'true')
      }
    })
    await d.page.reload()
    await d.page.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
    await bridge(d.page, 'navigate', `/${secondSlug}/chat`)
    await expect
      .poll(() => bridge(d.page, 'getState'), { timeout: 40000 })
      .toMatchObject({ workspaceId: secondOrg.id, runtimeReady: true })
    await d.configure()

    // Create a conversation and a Today note in the second cloud workspace before cutover.
    const beforeCutover = 'before-cutover-' + randomUUID()
    const beforeReply = 'reply-before-' + randomUUID()
    await sendPrompt(d.page, `[MARK:${beforeCutover}] [SCRIPTED:REPLY:${beforeReply}]`)
    await expect(d.page.getByText(beforeReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    const sessionId = route(d.page).split('/').at(-1)!

    await bridge(d.page, 'navigate', `/${secondSlug}/today`)
    const legacySection = d.page.locator('[data-today-date]').first()
    const beforeToday = 'today-before-' + randomUUID()
    await legacySection
      .locator('[data-today-bullet]')
      .first()
      .locator('..')
      .click({ timeout: 15000 })
    await legacySection.getByRole('textbox').pressSequentially(beforeToday, { timeout: 15000 })
    await legacySection.getByRole('textbox').press('Enter')
    await expect(d.page.getByText(beforeToday, { exact: true })).toBeVisible({ timeout: 20000 })

    // Reproduce the real-world Desktop state where Electron main holds the signed-in cookie
    // while renderer localStorage lacks `lody_auth_token`.
    await d.page.evaluate(() => {
      localStorage.removeItem('lody_auth_token')
    })

    // 2. Restart with the Rust engine enabled: must boot directly into cloud mode and
    //    reconnect to the exact second cloud workspace without hanging or rejecting Bot flocks.
    await d.close()
    await d.launch({ appServer: { binary } })
    watchConsole(log)
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    // Do NOT manually navigate: the app must land on the active second cloud workspace automatically.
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
        path: `/${secondSlug}/chat`,
        workspaceId: secondOrg.id,
        runtimeReady: true
      })

    // The prior conversation syncs back from cloud and the user can continue chatting in it.
    await bridge(d.page, 'navigate', `/${secondSlug}/sessions/${sessionId}`)
    await expect(d.page.getByText(beforeReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    const afterCutover = 'after-cutover-' + randomUUID()
    const afterReply = 'reply-after-' + randomUUID()
    await sendPrompt(d.page, `[MARK:${afterCutover}] [SCRIPTED:REPLY:${afterReply}]`)
    await expect(d.page.getByText(afterReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })

    // A brand-new chat with Roost history enabled also works on the Rust engine.
    await bridge(d.page, 'navigate', `/${secondSlug}/chat`)
    const roostPrompt = 'roost-after-' + randomUUID()
    const roostReply = 'roost-reply-' + randomUUID()
    await sendPrompt(d.page, `[MARK:${roostPrompt}] [SCRIPTED:REPLY:${roostReply}]`)
    await expect(d.page.getByText(roostReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })

    // Prior Today notes sync back and new Today notes persist cleanly.
    await bridge(d.page, 'navigate', `/${secondSlug}/today`)
    await expect(d.page.getByText(beforeToday, { exact: true })).toBeVisible({ timeout: 30000 })
    const rustSection = d.page.locator('[data-today-date]').first()
    const afterToday = 'today-after-' + randomUUID()
    await rustSection.locator('[data-today-bullet]').last().locator('..').click({ timeout: 15000 })
    await rustSection.getByRole('textbox').last().pressSequentially(afterToday, { timeout: 15000 })
    await rustSection.getByRole('textbox').last().press('Enter')
    await expect(d.page.getByText(afterToday, { exact: true })).toBeVisible({ timeout: 20000 })
    expect(deniedErrors).toEqual([])

    // 3. Sign out from Account settings -> "Use without an account" must work immediately without
    //    restarting Lody (local daemon stays up and bridge port reissues at the new accountEpoch).
    await bridge(d.page, 'navigate', `/${secondSlug}/settings/account`)
    await d.page.getByRole('button', { name: 'Sign out', exact: true }).click({ timeout: 20000 })
    const useLocally = d.page.getByRole('button', { name: 'Use without an account' })
    await expect(useLocally).toBeVisible({ timeout: 25000 })
    await useLocally.click()

    const localWsId = await waitForReadyWorkspace((id) => id.startsWith('lw_'))
    // Close the settings dialog if it remained open from Account settings before sign-out.
    await d.page.keyboard.press('Escape')
    await d.configure()
    const localPrompt = 'local-after-signout-' + randomUUID()
    const localReply = 'local-reply-' + randomUUID()
    await sendPrompt(d.page, `[MARK:${localPrompt}] [SCRIPTED:REPLY:${localReply}]`)
    await expect(d.page.getByText(localReply, { exact: false }).first()).toBeVisible({
      timeout: 30000
    })
    await expect(d.page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden({
      timeout: 20000
    })

    // 4. Cold restart while signed out (with cloud workspace-catalog.json on disk) still opens
    //    the local workspace cleanly.
    await d.close()
    await d.launch({ appServer: { binary } })
    watchConsole(log)
    expect(await waitForReadyWorkspace((id) => id === localWsId)).toBe(localWsId)

    // 5. Same-window re-login from local mode returns to the cloud workspace (without restart
    //    or manually clearing lastLocalWorkspace).
    const relogin = await d.invoke<{ data: { user: { id: string }; token: string } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(relogin.data.user.id).toBe(userId)
    await bridge(d.page, 'navigate', `/${secondSlug}/chat`)
    expect(await waitForReadyWorkspace((id) => id === secondOrg.id)).toBe(secondOrg.id)
    expect(await d.page.evaluate(() => localStorage.getItem('lody:lastLocalWorkspace'))).toBeNull()

    // 6. Revoked server session with stored Electron cookie and absent localStorage token:
    //    cold start must redirect to /login, and "Use without an account" must enter local mode
    //    instead of looping back to /login.
    const serverSignOut = await fetch(`${convexUrl}/api/auth/sign-out`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${relogin.data.token}`
      },
      body: '{}'
    })
    expect(serverSignOut.ok).toBe(true)
    await d.page.evaluate(() => {
      localStorage.removeItem('lody_auth_token')
    })
    await d.close()
    await d.launch({ appServer: { binary } })
    watchConsole(log)
    const useLocallyAfterRevoke = d.page.getByRole('button', { name: 'Use without an account' })
    await expect(useLocallyAfterRevoke).toBeVisible({ timeout: 25000 })
    await useLocallyAfterRevoke.click()
    expect(await waitForReadyWorkspace((id) => id === localWsId)).toBe(localWsId)

    // 7. Sign back in and roll back to the legacy engine: cloud workspace still opens cleanly.
    await d.invoke('auth.signInWithDevEmailPassword', { email, password, rememberMe: true })
    await d.close()
    await d.launch({ appServer: null })
    watchConsole(log)
    const cloudAfterRollback = await waitForReadyWorkspace(
      (id) => id !== '' && !id.startsWith('lw_')
    )
    expect([firstWorkspaceId, secondOrg.id]).toContain(cloudAfterRollback)
    expect(route(d.page)).toMatch(new RegExp(`^/(${firstSlug}|${secondSlug})/chat$`))
    expect(deniedErrors).toEqual([])
  } catch (error) {
    await saveFailureArtifacts(d, 'cutover-window')
    throw error
  } finally {
    await d.dispose()
  }
})

test('switching a legacy E2EE cloud workspace to the Rust engine opens its E2EE gate cleanly without hanging', async () => {
  test.setTimeout(240000)
  const { createDesktop } = await fixture()
  const d = await createDesktop()
  const { workspaceId: plainWsId, workspaceSlug: plainSlug } = d.server.readyInfo
  try {
    // 1. Start in legacy (non-Rust) mode with a real E2EE cloud workspace and chat in it.
    const e2eeWsId = await d.setup()
    const log = join(d.box.root, 'console.log')
    d.app.context().on('console', (m) => void appendFile(log, `[${m.type()}] ${m.text()}\n`))
    await d.configure()
    const secret = await d.canary('e2ee-cutover-prompt')
    const reply = await d.canary('e2ee-cutover-reply')
    await sendPrompt(d.page, `[MARK:${secret}] [SCRIPTED:REPLY:${reply}]`)
    await expect(d.page.getByText(reply, { exact: false }).first()).toBeVisible({ timeout: 30000 })
    await expect(d.page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden({
      timeout: 20000
    })
    const sessionId = route(d.page).split('/').at(-1)!
    await d.waitForStream(`${e2eeWsId}:s:${sessionId}`)

    // Simulate cookie-only Desktop state while the active preferred workspace is the E2EE one.
    await d.page.evaluate(() => {
      localStorage.removeItem('lody_auth_token')
    })

    // 2. Restart with the Rust engine enabled: must land on the E2EE workspace's admission/recovery
    //    route (never hang on local_workspace_starting, never silently drop into another workspace).
    await d.close()
    await d.launch({ appServer: { binary } })
    d.app.context().on('console', (m) => void appendFile(log, `[${m.type()}] ${m.text()}\n`))
    await expect
      .poll(() => d.invoke('app.getAppServerBridgeStatus'), { timeout: 25000 })
      .toMatchObject({ active: true, bridgeReady: true, ownership: 'spawned' })

    await expect.poll(() => route(d.page), { timeout: 40000 }).toBe(`/workspace/e2ee/${e2eeWsId}`)

    // Ordinary cloud workspaces remain immediately usable after switching to the Rust engine.
    await d.page.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
    await bridge(d.page, 'navigate', `/${plainSlug}/chat`)
    await expect
      .poll(() => bridge(d.page, 'getState'), { timeout: 40000 })
      .toMatchObject({ workspaceId: plainWsId, runtimeReady: true })
    expect(
      await d.invoke('nativeWorkspaceMeta.waitForContentRemote', {
        workspaceId: plainWsId,
        timeoutMs: 15000
      })
    ).toBe(true)
  } catch (error) {
    await saveFailureArtifacts(d, 'e2ee-cutover-window')
    throw error
  } finally {
    await d.dispose()
  }
})

test('two windows run concurrent chat and Today operations on a cloud workspace and a local workspace through one app server', async () => {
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
    const initialStatus = await d.invoke<{ serverInstanceId: string | null }>(
      'app.getAppServerBridgeStatus'
    )
    expect(initialStatus.serverInstanceId).toBeTruthy()

    await d.presetPage()
    await d.page.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
    let localId = ''
    await expect
      .poll(
        async () => {
          const state = await bridge<{ workspaceId?: string; runtimeReady?: boolean } | undefined>(
            d.page,
            'getState'
          ).catch(() => undefined)
          localId = state?.workspaceId ?? ''
          return state?.runtimeReady === true && localId.startsWith('lw_')
        },
        { timeout: 40000 }
      )
      .toBe(true)
    await d.configure()

    const login = await d.invoke<{ data: { user: { id: string } } }>(
      'auth.signInWithDevEmailPassword',
      { email, password, rememberMe: true }
    )
    expect(login.data.user.id).toBe(userId)
    await d.invoke('auth.setActive', { organizationId: workspaceId })
    await bridge(d.page, 'navigate', `/${workspaceSlug}/chat`)
    await expect
      .poll(() => bridge(d.page, 'getState'), { timeout: 40000 })
      .toMatchObject({ workspaceId, runtimeReady: true })
    await d.configure()

    const opened = d.app.waitForEvent('window')
    await d.invoke('app.openWindow', { workspace: localId })
    const second = await opened
    await second.waitForFunction(() => Reflect.get(window, '__LODY_E2E_BRIDGE__'))
    await bridge(second, 'navigate', `/${localId}/chat`)
    await expect
      .poll(() => bridge(second, 'getState'), { timeout: 40000 })
      .toMatchObject({ workspaceId: localId, runtimeReady: true })

    // Both windows share the single spawned lody-app-server instance.
    const dualStatus = await d.invoke<{
      active: boolean
      bridgeReady: boolean
      ownership: string
      serverInstanceId: string | null
    }>('app.getAppServerBridgeStatus')
    expect(dualStatus).toMatchObject({
      active: true,
      bridgeReady: true,
      ownership: 'spawned',
      serverInstanceId: initialStatus.serverInstanceId
    })

    const cloudPrompt = 'cloud-prompt-' + randomUUID()
    const localPrompt = 'local-prompt-' + randomUUID()
    const cloudBarrier = join(d.box.root, 'hold-cloud')
    const localBarrier = join(d.box.root, 'hold-local')
    const composer = (page: Page) => page.locator('[data-keyboard-nav="composer"]')
    const send = async (page: Page, text: string) => {
      await composer(page).fill(text, { timeout: 20000 })
      await page.getByRole('button', { name: 'Send', exact: true }).click({ timeout: 15000 })
    }

    await Promise.all([
      send(d.page, `[MARK:${cloudPrompt}] [SCRIPTED:HOLD:${cloudBarrier}]`),
      send(second, `[MARK:${localPrompt}] [SCRIPTED:HOLD:${localBarrier}]`)
    ])
    await Promise.all([
      expect(d.page.getByText('Hold started.', { exact: true })).toBeVisible({ timeout: 30000 }),
      expect(second.getByText('Hold started.', { exact: true })).toBeVisible({ timeout: 30000 })
    ])
    await Promise.all([
      writeFile(join(cloudBarrier, 'release'), 'cloud-reply'),
      writeFile(join(localBarrier, 'release'), 'local-reply')
    ])
    await Promise.all([
      expect(d.page.getByText('Hold released: cloud-reply', { exact: false })).toBeVisible({
        timeout: 20000
      }),
      expect(second.getByText('Hold released: local-reply', { exact: false })).toBeVisible({
        timeout: 20000
      })
    ])
    await expect(d.page.getByText(localPrompt, { exact: false })).toHaveCount(0)
    await expect(second.getByText(cloudPrompt, { exact: false })).toHaveCount(0)

    const cloudNote = 'cloud-today-' + randomUUID()
    const localNote = 'local-today-' + randomUUID()
    await Promise.all([
      bridge(d.page, 'navigate', `/${workspaceSlug}/today`),
      bridge(second, 'navigate', `/${localId}/today`)
    ])
    const addNote = async (page: Page, text: string) => {
      const section = page.locator('[data-today-date]').first()
      await section.locator('[data-today-bullet]').first().locator('..').click({ timeout: 15000 })
      await section.getByRole('textbox').pressSequentially(text, { timeout: 15000 })
      await section.getByRole('textbox').press('Enter')
    }
    await addNote(d.page, cloudNote)
    await addNote(second, localNote)
    await expect(d.page.getByText(cloudNote, { exact: true })).toBeVisible({ timeout: 20000 })
    await expect(second.getByText(localNote, { exact: true })).toBeVisible({ timeout: 20000 })
    await expect(d.page.getByText(localNote, { exact: true })).toHaveCount(0)
    await expect(second.getByText(cloudNote, { exact: true })).toHaveCount(0)
  } catch (error) {
    for (const [index, page] of (d.app?.windows() ?? []).entries())
      await page
        .screenshot({ path: test.info().outputPath(`multi-ws-window-${index}.png`) })
        .catch(() => {})
    await cp(join(d.box.dataDir, 'logs'), test.info().outputPath('logs'), { recursive: true })
    await cp(join(d.box.root, 'console.log'), test.info().outputPath('console.log'))
    throw error
  } finally {
    await d.dispose()
  }
})
