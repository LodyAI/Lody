import { test, expect, type Page, type TestInfo } from '../../../e2e/node_modules/@playwright/test'
import { COMPOSER_SELECTOR, createCloudAcceptanceFixture } from './lib/cloud-fixture.mts'
import { getCaseRng, selectProject as selectProjectShared } from './lib/host-endpoint.mts'

const SPEC_FILE = 'main-desktop-cloud-schedules.spec.ts'

test.setTimeout(360000)

type SessionFormat = 'roost' | 'loro'

interface AcpEvent {
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
  outcome?: string
}

function nextWholeMinute(minLeadMs: number): number {
  return Math.ceil((Date.now() + minLeadMs) / 60_000) * 60_000
}

async function waitUntilEpoch(targetMs: number): Promise<void> {
  const remaining = targetMs - Date.now()
  if (remaining > 0) {
    await new Promise((r) => setTimeout(r, remaining))
  }
}

function countMarkerStarts(events: AcpEvent[], marker: string): number {
  return events.filter(
    (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === marker
  ).length
}

async function formatLocalDatetimeInput(page: Page, epochMs: number): Promise<string> {
  return page.evaluate((ms) => {
    const d = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  }, epochMs)
}

async function routePath(page: Page): Promise<string> {
  const url = page.url()
  const hashIndex = url.indexOf('#')
  const hash = hashIndex >= 0 ? url.slice(hashIndex + 1) : ''
  return hash.split('?')[0] || '/'
}

async function waitForRuntimeReady(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const bridge = (
            window as unknown as { __LODY_E2E_BRIDGE__?: { getState: () => unknown } }
          ).__LODY_E2E_BRIDGE__
          return bridge ? bridge.getState() : null
        }),
      { timeout: 45000 }
    )
    .toMatchObject({ runtimeReady: true })
}

async function createDesktopClient(testInfo: TestInfo) {
  const base = await createCloudAcceptanceFixture({
    testInfo,
    specFile: SPEC_FILE,
    showWindow: process.env.LODY_E2E_SHOW_WINDOW === '1'
  })
  const client = {
    base,
    get page() {
      return base.page
    },
    get pageErrors() {
      return base.pageErrors
    },
    get reactErrors() {
      return base.consoleLines.filter(
        (line) =>
          line.startsWith('[error]') &&
          /react error|react-dom|react\.dev\/errors|error occurred in the </i.test(line)
      )
    },
    get workspaceId() {
      return base.workspaceId
    },
    get workspaceSlug() {
      return base.workspaceSlug
    },
    get rng() {
      return base.rng
    },
    readAcpEvents: () => base.readAcpEvents(),
    invoke: <T = unknown>(ipcChannel: string, ...args: unknown[]) =>
      base.invoke<T>(ipcChannel, ...args),
    bridge: <T = unknown>(method: string, ...args: unknown[]) => base.bridge<T>(method, ...args),
    async presetPage(roost: boolean) {
      const page = base.page!
      await page.evaluate((enableRoost) => {
        localStorage.setItem('lody-language', JSON.stringify('en'))
        localStorage.setItem('lody-developer-mode-enabled', 'true')
        localStorage.setItem('lody-roost-history-enabled', enableRoost ? 'true' : 'false')
        localStorage.setItem('lody-queued-message-behavior', JSON.stringify('queue'))
      }, roost)
      await page.reload()
      await page.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, { timeout: 30000 })
    },
    async signInAndOpenWorkspace(roost = true) {
      const page = await base.signInAndOpenWorkspace({ roost })
      await page.evaluate(() => {
        localStorage.setItem('lody-queued-message-behavior', JSON.stringify('queue'))
      })
      return page
    },
    async restartAndOpenWorkspace(roost = true) {
      await base.closeApp()
      const page = await base.launch()
      await client.presetPage(roost)
      await waitForRuntimeReady(page)
      await base.bridge('navigate', `/${base.workspaceSlug}/chat`)
      await expect
        .poll(() => base.bridge('getState'), { timeout: 45000 })
        .toMatchObject({ workspaceId: base.workspaceId, runtimeReady: true })
      await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })
      return page
    },
    async configureLocalAgent() {
      return base.configure()
    },
    saveFailureArtifacts: (prefix: string, error?: unknown) =>
      base.saveFailureArtifacts(prefix, error),
    dispose: (failed: boolean) => base.dispose(failed)
  }
  return client
}

type DesktopClient = Awaited<ReturnType<typeof createDesktopClient>>

async function selectProject(page: Page, projectName: string): Promise<void> {
  await selectProjectShared(page, projectName)
}

async function navigateToSession(
  client: DesktopClient,
  wsSlug: string,
  sessionId: string
): Promise<void> {
  const page = client.page!
  await client.bridge('navigate', `/${wsSlug}/sessions/${sessionId}`)
  await expect(page).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  await expect(page.locator(`[data-window-session-stream-ready="${sessionId}"]`)).toBeVisible({
    timeout: 30000
  })
  await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
}

async function createSessionOfFormat(
  client: DesktopClient,
  format: SessionFormat,
  projectName: string
): Promise<string> {
  const page = client.page!
  await client.presetPage(format === 'roost')
  await waitForRuntimeReady(page)
  await client.bridge('navigate', `/${client.workspaceSlug}/chat`)
  await expect
    .poll(() => client.bridge('getState'), { timeout: 45000 })
    .toMatchObject({ workspaceId: client.workspaceId, runtimeReady: true })
  await selectProject(page, projectName)

  const seedToken = client.rng.token(`${format}-seed`)
  await page.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${seedToken}]`)
  await expect(page.getByTestId('composer-send')).toBeEnabled({ timeout: 15000 })
  await page.getByTestId('composer-send').click()

  await expect
    .poll(() => routePath(page), { timeout: 30000 })
    .toMatch(new RegExp(`^/${client.workspaceSlug}/sessions/[^/]+$`, 'u'))
  const sessionId = (await routePath(page)).split('/').at(-1)!
  await expect(
    page
      .locator('[data-conversation-scroll-engine]')
      .getByText(`Echo: [MARK:${seedToken}]`, { exact: false })
      .first()
  ).toBeVisible({ timeout: 30000 })
  return sessionId
}

async function renameSession(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  sessionId: string,
  title: string
): Promise<void> {
  const page = client.page!
  const row = page.locator(`[data-sidebar-session-id="${sessionId}"]`).first()
  await expect(row).toBeVisible({ timeout: 20000 })
  await row.click({ button: 'right' })
  await page
    .getByRole('menuitem', { name: /^(Rename|重命名)$/u })
    .first()
    .click()
  const dialog = page.getByRole('dialog').last()
  await dialog.locator('textarea, input').first().fill(title)
  await dialog
    .getByRole('button', { name: /^(Save|保存)$/u })
    .first()
    .click()
  await expect(row.getByText(title)).toBeVisible({ timeout: 15000 })
}

async function createOneTimeSchedule(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  wsSlug: string,
  args: {
    title: string
    prompt: string
    runAtMs: number
    sessionTitle?: string
    projectName?: string
  }
): Promise<void> {
  const page = client.page!
  await waitForRuntimeReady(page)
  await expect
    .poll(
      async () => {
        const st = (await client.bridge('getState')) as { agentConfigs?: unknown[] }
        return Array.isArray(st.agentConfigs) && st.agentConfigs.length > 0
      },
      { timeout: 20000 }
    )
    .toBe(true)
  await client.bridge('navigate', `/${wsSlug}/schedules`)
  const newBtn = page.getByRole('button', { name: /new schedule|create schedule/i }).first()
  await expect(newBtn).toBeVisible({ timeout: 20000 })
  await newBtn.click()

  const dialog = page.getByRole('dialog').last()
  await expect(dialog).toBeVisible({ timeout: 10000 })

  const nameInput = dialog.getByLabel('Name').first()
  await expect(nameInput).toBeVisible({ timeout: 10000 })
  await nameInput.fill(args.title)

  const promptInput = dialog.getByLabel('What should the Agent do?').first()
  await expect(promptInput).toBeVisible({ timeout: 10000 })
  await promptInput.fill(args.prompt)

  // Target the specific roost or loro session when provided.
  if (args.sessionTitle) {
    await dialog
      .getByRole('combobox', { name: /Send to/i })
      .or(dialog.getByLabel(/Send to/i))
      .first()
      .click()
    await page
      .getByRole('option', { name: /An existing chat/i })
      .first()
      .click()
    const chatBtn = dialog.getByRole('button', { name: /Select a chat|Pick a chat|Chat/i }).first()
    if (await chatBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
      await chatBtn.click()
    } else {
      await dialog
        .locator('button')
        .filter({ hasText: /Choose|Select/i })
        .last()
        .click()
    }
    const option = page
      .locator('[role="option"], [role="menuitem"]')
      .filter({ hasText: args.sessionTitle })
      .first()
    await expect(option).toBeVisible({ timeout: 10000 })
    await option.click()
  } else {
    const machinePlaceholder = dialog.getByRole('button', { name: /^Machine$/i }).first()
    if (await machinePlaceholder.isVisible().catch(() => false)) {
      await expect(machinePlaceholder).toBeHidden({ timeout: 15000 })
    }
    if (args.projectName) {
      await selectProjectShared(page, args.projectName, { scope: dialog })
    }
  }

  await dialog
    .getByRole('combobox', { name: 'Repeat' })
    .or(dialog.getByLabel('Repeat'))
    .first()
    .click()
  await page
    .getByRole('option', { name: /^Once$/i })
    .first()
    .click()

  const localValue = await formatLocalDatetimeInput(page, args.runAtMs)
  const runAtInput = dialog.locator('input[type="datetime-local"][aria-label="Run at"]').first()
  await expect(runAtInput).toBeVisible({ timeout: 10000 })
  await runAtInput.fill(localValue)

  await dialog
    .getByRole('button', { name: /^Save schedule$/i })
    .last()
    .click()
  await expect(dialog).toBeHidden({ timeout: 15000 })
  await expect(
    page.locator('[data-schedule-row]').filter({ hasText: args.title }).first()
  ).toBeVisible({ timeout: 15000 })
}

async function scheduleMessageInSession(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  wsSlug: string,
  sessionId: string,
  args: { text: string; runAtMs: number }
): Promise<void> {
  const page = client.page!
  await navigateToSession(client, wsSlug, sessionId)
  await page.locator(COMPOSER_SELECTOR).first().fill(args.text)

  await page
    .getByRole('button', { name: /Add attachment/i })
    .first()
    .click()
  await page
    .getByRole('menuitem', { name: /Schedule send/i })
    .first()
    .click()

  const dialog = page
    .getByRole('dialog')
    .filter({ hasText: /Schedule send/i })
    .last()
  await expect(dialog).toBeVisible({ timeout: 10000 })
  const localValue = await formatLocalDatetimeInput(page, args.runAtMs)
  const dtInput = dialog.locator('input[type="datetime-local"]').first()
  await expect(dtInput).toBeVisible({ timeout: 10000 })
  await dtInput.fill(localValue)
  await dialog.getByRole('button', { name: /^Apply$/i }).click()
  await expect(dialog).toBeHidden({ timeout: 10000 })
  await expect(page.getByText(/Scheduled\s*·/i).first()).toBeVisible({ timeout: 10000 })

  const sendBtn = page.getByTestId('composer-send')
  await expect(sendBtn).toBeEnabled({ timeout: 10000 })
  await sendBtn.click()
  await expect
    .poll(
      () =>
        page
          .locator(COMPOSER_SELECTOR)
          .first()
          .evaluate((el) =>
            el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
              ? el.value.trim()
              : (el.textContent ?? '').trim()
          ),
      { timeout: 15000 }
    )
    .toBe('')
  await expect(page.getByText(args.text, { exact: false }).first()).toBeVisible({ timeout: 15000 })
}

async function cancelScheduledMessage(
  client: Awaited<ReturnType<typeof createDesktopClient>>,
  wsSlug: string,
  marker: string
): Promise<void> {
  const page = client.page!
  await client.bridge('navigate', `/${wsSlug}/schedules`)
  await expect(page).toHaveURL(new RegExp(`#/${wsSlug}/schedules(?:\\?.*)?$`, 'u'), {
    timeout: 15000
  })
  const row = page.locator('[data-schedule-row]').filter({ hasText: marker }).first()
  await expect(row).toBeVisible({ timeout: 15000 })
  await row.getByRole('button').first().click()

  const dialog = page.getByRole('dialog').last()
  await expect(dialog).toBeVisible({ timeout: 10000 })
  const cancelBtn = dialog.getByRole('button', { name: /Cancel scheduled message/i }).first()
  await expect(cancelBtn).toBeVisible({ timeout: 10000 })
  await cancelBtn.click()
  await expect(dialog).toBeHidden({ timeout: 15000 })
  await expect(row).toContainText(/Cancelled|Cancelling/i, { timeout: 15000 })
  await expect(row).toContainText(/Cancelled/i, { timeout: 15000 })
}

test('plain-cloud desktop schedules and scheduled messages (roost & loro): once task, live send, cancel, missed on restart, signed-out guard', async ({}, testInfo: TestInfo) => {
  const d = await createDesktopClient(testInfo)
  const ctx = d
  let failed = false
  try {
    await d.signInAndOpenWorkspace(true)
    const { projectName } = await d.configureLocalAgent()
    const roostSid = await createSessionOfFormat(d, 'roost', projectName)
    const roostSoloSid = await createSessionOfFormat(d, 'roost', projectName)
    const loroSid = await createSessionOfFormat(d, 'loro', projectName)

    const id = d.rng.uuid().slice(0, 6)
    // Reload directly onto /schedules with an empty renderer cache and verify the
    // Machine picker loads agent configs, enables, and allows creating a schedule.
    await d.bridge('navigate', `/${ctx.workspaceSlug}/schedules`)
    await d.page!.waitForURL((u) => u.href.includes(`/${ctx.workspaceSlug}/schedules`), {
      timeout: 15_000
    })
    await d.page!.reload()
    await d.page!.waitForFunction(() => !!Reflect.get(window, 'ipc'), undefined, {
      timeout: 30_000
    })
    await waitForRuntimeReady(d.page!)
    const reloadNewBtn = d
      .page!.getByRole('button', { name: /new schedule|create schedule/i })
      .first()
    await expect(reloadNewBtn).toBeVisible({ timeout: 20_000 })
    await reloadNewBtn.click()
    const reloadDialog = d.page!.getByRole('dialog').last()
    await expect(reloadDialog).toBeVisible({ timeout: 10_000 })
    const reloadMachineTrigger = reloadDialog.getByTestId('chat-machine-trigger').first()
    await expect(reloadMachineTrigger).toBeEnabled({ timeout: 20_000 })
    const reloadTitle = `ReloadSched-${id}`
    await reloadDialog.getByLabel('Name').first().fill(reloadTitle)
    await reloadDialog.getByLabel('What should the Agent do?').first().fill(`Reload check ${id}`)
    await reloadDialog
      .getByRole('combobox', { name: 'Repeat' })
      .or(reloadDialog.getByLabel('Repeat'))
      .first()
      .click()
    await d
      .page!.getByRole('option', { name: /^Once$/i })
      .first()
      .click()
    const farFutureMs = nextWholeMinute(60 * 60_000)
    const reloadRunAt = reloadDialog
      .locator('input[type="datetime-local"][aria-label="Run at"]')
      .first()
    await reloadRunAt.fill(await formatLocalDatetimeInput(d.page!, farFutureMs))
    await reloadDialog
      .getByRole('button', { name: /^Save schedule$/i })
      .last()
      .click()
    await expect(reloadDialog).toBeHidden({ timeout: 15_000 })
    await expect(
      d.page!.locator('[data-schedule-row]').filter({ hasText: reloadTitle }).first()
    ).toBeVisible({ timeout: 15_000 })

    const roostSessionTitle = `RoostSched-${id}`
    const roostSoloSessionTitle = `RoostLiveSolo-${id}`
    const loroSessionTitle = `LoroSched-${id}`
    await renameSession(d, roostSid, roostSessionTitle)
    await renameSession(d, roostSoloSid, roostSoloSessionTitle)
    await renameSession(d, loroSid, loroSessionTitle)
    const roostTaskTitle = `OnceRoost-${id}`
    const loroTaskTitle = `OnceLoro-${id}`
    const roostTaskTok = `once-task-roost-${id}`
    const loroTaskTok = `once-task-loro-${id}`
    const roostMsgLiveTok = `msg-live-roost-${id}`
    const roostSoloMsgLiveTok = `msg-live-roost-solo-${id}`
    const loroMsgLiveTok = `msg-live-loro-${id}`
    const roostMsgCancelTok = `msg-cancel-roost-${id}`
    const loroMsgCancelTok = `msg-cancel-loro-${id}`
    const roostMsgMissedTok = `msg-missed-roost-${id}`
    const loroMsgMissedTok = `msg-missed-loro-${id}`
    const roostSignedOutTaskTitle = `OutTaskRoost-${id}`
    const loroSignedOutTaskTitle = `OutTaskLoro-${id}`
    const roostSignedOutTaskTok = `out-task-roost-${id}`
    const loroSignedOutTaskTok = `out-task-loro-${id}`
    const roostSignedOutMsgTok = `out-msg-roost-${id}`
    const loroSignedOutMsgTok = `out-msg-loro-${id}`

    // =========================================================================
    // Window T1: once tasks (roost & loro) + live scheduled messages + cancel
    // =========================================================================
    const t1 = nextWholeMinute(40_000)
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: roostTaskTitle,
      prompt: `[MARK:${roostTaskTok}]`,
      runAtMs: t1,
      sessionTitle: roostSessionTitle,
      projectName
    })
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: loroTaskTitle,
      prompt: `[MARK:${loroTaskTok}]`,
      runAtMs: t1,
      sessionTitle: loroSessionTitle,
      projectName
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostMsgLiveTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSoloSid, {
      text: `[MARK:${roostSoloMsgLiveTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroMsgLiveTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostMsgCancelTok}]`,
      runAtMs: t1
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroMsgCancelTok}]`,
      runAtMs: t1
    })
    await cancelScheduledMessage(d, ctx.workspaceSlug, roostMsgCancelTok)
    await cancelScheduledMessage(d, ctx.workspaceSlug, loroMsgCancelTok)
    expect(Date.now()).toBeLessThan(t1)

    // Non-conflicting Roost live scheduled message must deliver on time (not delayed by busy retry).
    await expect
      .poll(
        async () => {
          const evs = await d.readAcpEvents()
          return countMarkerStarts(evs, roostSoloMsgLiveTok)
        },
        { timeout: Math.max(10_000, t1 - Date.now() + 10_000), intervals: [500, 1000] }
      )
      .toBe(1)
    console.log(`[schedules] roostSoloLive delivered at t1+${Date.now() - t1}ms`)

    // Same-session, same-minute tasks may hit the 30s SESSION_BUSY retry delay
    // (matching stable's retry convention); wait past the retry cycle and assert
    // both execute exactly once.
    await expect
      .poll(
        async () => {
          const evs = await d.readAcpEvents()
          return {
            roostTask: countMarkerStarts(evs, roostTaskTok),
            loroTask: countMarkerStarts(evs, loroTaskTok),
            roostLive: countMarkerStarts(evs, roostMsgLiveTok),
            loroLive: countMarkerStarts(evs, loroMsgLiveTok),
            roostSoloLive: countMarkerStarts(evs, roostSoloMsgLiveTok)
          }
        },
        { timeout: Math.max(95_000, t1 - Date.now() + 95_000), intervals: [500, 1000] }
      )
      .toEqual({ roostTask: 1, loroTask: 1, roostLive: 1, loroLive: 1, roostSoloLive: 1 })
    console.log(`[schedules] all T1 tasks & live messages executed once by t1+${Date.now() - t1}ms`)

    // Verify UI results: tasks show completion/result; live messages disappeared from waiting list;
    // cancelled messages stayed cancelled and never executed.
    await d.bridge('navigate', `/${ctx.workspaceSlug}/schedules`)
    for (const title of [roostTaskTitle, loroTaskTitle]) {
      const row = d.page!.locator('[data-schedule-row]').filter({ hasText: title }).first()
      await expect(row).toBeVisible({ timeout: 15000 })
      await expect(row).not.toContainText(/Runs /i, { timeout: 20000 })
    }
    for (const tok of [roostMsgLiveTok, roostSoloMsgLiveTok, loroMsgLiveTok]) {
      await expect(
        d
          .page!.locator('[data-schedule-row]')
          .filter({ hasText: tok })
          .filter({ hasText: /Waiting to send|Sends /i })
      ).toHaveCount(0, { timeout: 20000 })
    }
    for (const tok of [roostMsgCancelTok, loroMsgCancelTok]) {
      await expect(
        d.page!.locator('[data-schedule-row]').filter({ hasText: tok }).first()
      ).toContainText(/Cancelled/i, { timeout: 15000 })
    }

    await navigateToSession(d, ctx.workspaceSlug, roostSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostTaskTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostMsgLiveTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await navigateToSession(d, ctx.workspaceSlug, roostSoloSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostSoloMsgLiveTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await navigateToSession(d, ctx.workspaceSlug, loroSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${loroTaskTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${loroMsgLiveTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 20000 })

    // =========================================================================
    // Window T2: missed scheduled messages while app is closed + no dup on restart
    // =========================================================================
    const t2 = nextWholeMinute(25_000)
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostMsgMissedTok}]`,
      runAtMs: t2
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroMsgMissedTok}]`,
      runAtMs: t2
    })
    expect(Date.now()).toBeLessThan(t2)

    await closeDesktopApp(d.app!)
    d.app = undefined
    d.page = undefined

    await waitUntilEpoch(t2 + 3_000)
    await d.restartAndOpenWorkspace(true)

    await expect
      .poll(
        async () => {
          const evs = await d.readAcpEvents()
          return {
            roostTask: countMarkerStarts(evs, roostTaskTok),
            loroTask: countMarkerStarts(evs, loroTaskTok),
            roostLive: countMarkerStarts(evs, roostMsgLiveTok),
            roostSoloLive: countMarkerStarts(evs, roostSoloMsgLiveTok),
            loroLive: countMarkerStarts(evs, loroMsgLiveTok),
            roostCancel: countMarkerStarts(evs, roostMsgCancelTok),
            loroCancel: countMarkerStarts(evs, loroMsgCancelTok),
            roostMissed: countMarkerStarts(evs, roostMsgMissedTok),
            loroMissed: countMarkerStarts(evs, loroMsgMissedTok)
          }
        },
        { timeout: 45_000, intervals: [500, 1000] }
      )
      .toEqual({
        roostTask: 1,
        loroTask: 1,
        roostLive: 1,
        roostSoloLive: 1,
        loroLive: 1,
        roostCancel: 0,
        loroCancel: 0,
        roostMissed: 1,
        loroMissed: 1
      })

    await navigateToSession(d, ctx.workspaceSlug, roostSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${roostMsgMissedTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 25000 })
    await navigateToSession(d, ctx.workspaceSlug, loroSid)
    await expect(
      d
        .page!.locator('[data-conversation-scroll-engine]')
        .getByText(`Echo: [MARK:${loroMsgMissedTok}]`, { exact: false })
        .first()
    ).toBeVisible({ timeout: 25000 })

    // =========================================================================
    // Window T3: signed-out due tasks and scheduled messages must NOT execute
    // =========================================================================
    const t3 = nextWholeMinute(30_000)
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: roostSignedOutTaskTitle,
      prompt: `[MARK:${roostSignedOutTaskTok}]`,
      runAtMs: t3,
      sessionTitle: roostSessionTitle,
      projectName
    })
    await createOneTimeSchedule(d, ctx.workspaceSlug, {
      title: loroSignedOutTaskTitle,
      prompt: `[MARK:${loroSignedOutTaskTok}]`,
      runAtMs: t3,
      sessionTitle: loroSessionTitle,
      projectName
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, roostSid, {
      text: `[MARK:${roostSignedOutMsgTok}]`,
      runAtMs: t3
    })
    await scheduleMessageInSession(d, ctx.workspaceSlug, loroSid, {
      text: `[MARK:${loroSignedOutMsgTok}]`,
      runAtMs: t3
    })
    expect(Date.now()).toBeLessThan(t3)

    await d.invoke('auth.signOut')
    await waitUntilEpoch(t3 + 8_000)

    const finalEvs = await d.readAcpEvents()
    expect({
      roostOutTask: countMarkerStarts(finalEvs, roostSignedOutTaskTok),
      loroOutTask: countMarkerStarts(finalEvs, loroSignedOutTaskTok),
      roostOutMsg: countMarkerStarts(finalEvs, roostSignedOutMsgTok),
      loroOutMsg: countMarkerStarts(finalEvs, loroSignedOutMsgTok),
      roostTask: countMarkerStarts(finalEvs, roostTaskTok),
      loroTask: countMarkerStarts(finalEvs, loroTaskTok),
      roostLive: countMarkerStarts(finalEvs, roostMsgLiveTok),
      roostSoloLive: countMarkerStarts(finalEvs, roostSoloMsgLiveTok),
      loroLive: countMarkerStarts(finalEvs, loroMsgLiveTok),
      roostCancel: countMarkerStarts(finalEvs, roostMsgCancelTok),
      loroCancel: countMarkerStarts(finalEvs, loroMsgCancelTok),
      roostMissed: countMarkerStarts(finalEvs, roostMsgMissedTok),
      loroMissed: countMarkerStarts(finalEvs, loroMsgMissedTok)
    }).toEqual({
      roostOutTask: 0,
      loroOutTask: 0,
      roostOutMsg: 0,
      loroOutMsg: 0,
      roostTask: 1,
      loroTask: 1,
      roostLive: 1,
      roostSoloLive: 1,
      loroLive: 1,
      roostCancel: 0,
      loroCancel: 0,
      roostMissed: 1,
      loroMissed: 1
    })

    expect(d.pageErrors).toEqual([])
    expect(d.reactErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failure-schedules', error)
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
