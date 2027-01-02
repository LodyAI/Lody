import { test, expect, type Page, type TestInfo } from '../../../e2e/node_modules/@playwright/test'
import {
  COMPOSER_SELECTOR,
  createCloudAcceptanceFixture,
  type CloudAcceptanceFixture
} from './lib/cloud-fixture.mts'
import { observeAbsenceWindow } from './lib/diagnostics.mts'

const SPEC_FILE = 'main-desktop-cloud-session-flows.spec.ts'
const VISIBLE_COMPOSER_SELECTOR = '#chat-prompt:visible, [data-keyboard-nav="composer"]:visible'

test.setTimeout(360000)

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

async function readComposerText(page: Page): Promise<string> {
  const composer = page.locator(COMPOSER_SELECTOR).first()
  return composer
    .inputValue()
    .catch(async () => (await composer.textContent().catch(() => '')) ?? '')
}

async function waitForRuntimeReady(d: CloudAcceptanceFixture, p: Page) {
  await d.waitFor(
    'renderer runtimeReady',
    () =>
      p.evaluate(() =>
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
}

async function navigateToSession(d: CloudAcceptanceFixture, targetPage: Page, sessionId: string) {
  await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${sessionId}`)
  await expect(targetPage).toHaveURL(new RegExp(`#/[^/]+/sessions/${sessionId}(?:\\?.*)?$`, 'u'), {
    timeout: 30000
  })
  const streamLocator = targetPage.locator(`[data-window-session-stream-ready="${sessionId}"]`)
  if (!(await streamLocator.isVisible().catch(() => false))) {
    const firstTab = targetPage.locator('[role="tab"]').first()
    if (await firstTab.isVisible().catch(() => false)) {
      await firstTab.click()
    }
  }
  await expect(streamLocator).toBeVisible({ timeout: 30000 })
  await expect(targetPage.locator(VISIBLE_COMPOSER_SELECTOR).first()).toBeEditable({
    timeout: 20000
  })
}

async function sendAndWaitEcho(d: CloudAcceptanceFixture, p: Page, marker: string) {
  const composer = p.locator(VISIBLE_COMPOSER_SELECTOR).first()
  const sendBtn = p.locator('[data-testid="composer-send"]:visible').first()
  await composer.fill(`[MARK:${marker}]`)
  await expect(sendBtn).toBeEnabled({ timeout: 15000 })
  d.recordUiEvent('ui_send_click', { marker })
  await sendBtn.click()
  const viewport = p.locator('[data-conversation-scroll-engine]:visible').first()
  await d.waitFor(
    `UI reply visible for marker=${marker}`,
    () =>
      viewport
        .getByText(`Echo: [MARK:${marker}]`, { exact: false })
        .first()
        .isVisible()
        .catch(() => false),
    { timeoutMs: 30000 }
  )
  d.recordUiEvent('ui_reply_visible', { marker })
}

async function runSessionFlowsSuite(mode: 'roost' | 'loro', testInfo: TestInfo) {
  const isRoost = mode === 'roost'
  const tag = `[flows:${mode}]`
  const d = await createCloudAcceptanceFixture({
    testInfo,
    specFile: SPEC_FILE,
    showWindow: process.env.LODY_E2E_SHOW_WINDOW === '1'
  })
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: isRoost })
    const { projectName } = await d.configure({ scriptedAcpArgs: ['--behave', 'next-options'] })

    // ------------------------------------------------------------------
    // 1. Model switching (next turn uses new model + survives restart)
    // ------------------------------------------------------------------
    const m1 = d.rng.token(`${mode}-m1`)
    await sendAndWaitEcho(d, page, m1)
    await d.waitFor(
      `route to transition to created session for marker=${m1}`,
      () => new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u').test(routePath(page)),
      { timeoutMs: 30000 }
    )
    const sessionId = routePath(page).split('/').at(-1)!
    console.log(tag, 'created session:', sessionId)

    const initialPromptEv = (await d.readAcpEvents()).find(
      (ev) => ev.event === 'prompt-start' && ev.marker === m1
    )
    console.log(tag, 'initial model outcome:', initialPromptEv?.outcome)

    const runConfigTrigger = page.getByTestId('run-config-trigger')
    await expect(runConfigTrigger).toBeVisible({ timeout: 10000 })
    await runConfigTrigger.click()
    const runConfigMenu = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .first()
    await expect(runConfigMenu).toBeVisible({ timeout: 8000 })
    console.log(tag, 'run-config menu text:', JSON.stringify(await runConfigMenu.textContent()))
    const standardRow = runConfigMenu.getByText('Scripted Standard', { exact: false }).first()
    await expect(standardRow).toBeVisible({ timeout: 8000 })
    await standardRow.click()
    const quickOpt = page
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .getByText('Scripted Quick', { exact: true })
      .first()
    await expect(quickOpt).toBeVisible({ timeout: 8000 })
    await quickOpt.click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    const m2 = d.rng.token(`${mode}-m2`)
    await sendAndWaitEcho(d, page, m2)
    const afterSwitchEv = (await d.readAcpEvents()).find(
      (ev) => ev.event === 'prompt-start' && ev.marker === m2
    )
    console.log(tag, 'model after switch:', afterSwitchEv?.outcome)

    // Also send a distinctive early message token for Item 4 search checks later.
    const earlySearchToken = d.rng.token(`EARLYSEARCH_${mode}`)
    await sendAndWaitEcho(d, page, earlySearchToken)

    // Cold restart & confirm model persisted in UI and ACP next turn.
    await d.closeApp()
    const page2 = await d.launch()
    await waitForRuntimeReady(d, page2)
    await navigateToSession(d, page2, sessionId)

    const runConfigTrigger2 = page2.getByTestId('run-config-trigger')
    await expect(runConfigTrigger2).toBeVisible({ timeout: 10000 })
    await runConfigTrigger2.click()
    const menuAfterRestart =
      (await page2
        .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
        .first()
        .textContent({ timeout: 5000 })
        .catch(() => '')) ?? ''
    console.log(tag, 'model menu after restart:', JSON.stringify(menuAfterRestart))
    await page2.keyboard.press('Escape')
    await page2.keyboard.press('Escape')

    const m3 = d.rng.token(`${mode}-m3`)
    await sendAndWaitEcho(d, page2, m3)
    const afterRestartEv = (await d.readAcpEvents()).find(
      (ev) => ev.event === 'prompt-start' && ev.marker === m3
    )
    console.log(tag, 'model after restart:', afterRestartEv?.outcome)

    // ------------------------------------------------------------------
    // 1a. Real wheel scroll up to first message (m1) must stay in viewport
    //     without snapping back to bottom, then wheel back down to latest.
    // ------------------------------------------------------------------
    const scrollViewport = page2.locator('[data-conversation-scroll-engine]').first()
    await expect(scrollViewport).toBeVisible({ timeout: 10000 })
    const isInsideViewport = async (target: ReturnType<Page['locator']>): Promise<boolean> => {
      const vpBox = await scrollViewport.boundingBox()
      const elBox = await target.boundingBox().catch(() => null)
      if (!vpBox || !elBox || elBox.height <= 0) return false
      return elBox.y + elBox.height > vpBox.y + 4 && elBox.y < vpBox.y + vpBox.height - 4
    }
    const vpBox = await scrollViewport.boundingBox()
    expect(vpBox, 'conversation viewport must have a layout box').not.toBeNull()
    await page2.mouse.move(vpBox!.x + vpBox!.width / 2, vpBox!.y + vpBox!.height / 2)

    const firstMsgLoc = scrollViewport.getByText(m1, { exact: false }).first()
    const latestMsgLoc = scrollViewport.getByText(`Echo: [MARK:${m3}]`, { exact: false }).first()
    const startedAboveViewport = !(await isInsideViewport(firstMsgLoc))
    for (let step = 0; step < 25; step += 1) {
      if (await isInsideViewport(firstMsgLoc)) break
      await page2.mouse.wheel(0, -800)
      await page2.evaluate(
        () =>
          new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      )
    }
    expect(
      await isInsideViewport(firstMsgLoc),
      `real mouse.wheel up must bring first message (${m1}) inside viewport (startedAbove=${startedAboveViewport})`
    ).toBe(true)
    await observeAbsenceWindow(
      800,
      'verify real wheel scroll up holds first message inside viewport without snapping back',
      (ev) => d.recordBackendEvent(ev.stage, ev.detail)
    )
    expect(
      await isInsideViewport(firstMsgLoc),
      `first message (${m1}) must stay inside viewport after wheel scroll up (not pulled back to bottom)`
    ).toBe(true)

    for (let step = 0; step < 25; step += 1) {
      if (await isInsideViewport(latestMsgLoc)) break
      await page2.mouse.wheel(0, 800)
      await page2.evaluate(
        () =>
          new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      )
    }
    expect(
      await isInsideViewport(latestMsgLoc),
      `real mouse.wheel down must bring latest reply (${m3}) inside viewport`
    ).toBe(true)

    // ------------------------------------------------------------------
    // 1b. Fork session (continues conversing with preserved history)
    // ------------------------------------------------------------------
    // Target the fork action on the latest reply (inside the viewport), not turn 1 above it.
    let forkBtn = page2.getByRole('button', { name: 'Fork session', exact: true }).last()
    let forkBtnVisible = await forkBtn.isVisible().catch(() => false)
    if (!forkBtnVisible) {
      const moreBtn = page2
        .locator('button[aria-label="More options"], button[aria-haspopup="menu"]')
        .filter({ has: page2.locator('svg') })
        .last()
      if (await moreBtn.isVisible().catch(() => false)) {
        await moreBtn.click()
        const menuFork = page2.getByRole('menuitem', { name: /Fork/i }).first()
        if (await menuFork.isVisible({ timeout: 2000 }).catch(() => false)) {
          forkBtn = menuFork
          forkBtnVisible = true
        } else {
          await page2.keyboard.press('Escape')
        }
      }
    }
    expect(forkBtnVisible, 'Expected Fork session button or menu item to be visible').toBe(true)
    await expect(forkBtn).toBeVisible({ timeout: 10000 })
    await forkBtn.click()
    const forkMenu = page2
      .locator('[role="menu"], [role="dialog"], [data-radix-popper-content-wrapper]')
      .first()
    const forkMenuText = (await forkMenu.textContent({ timeout: 5000 }).catch(() => '')) ?? ''
    console.log(tag, 'fork menu text:', JSON.stringify(forkMenuText))
    const forkItem = forkMenu
      .locator('[role="menuitem"], button')
      .filter({ hasText: 'Fork to new session' })
      .first()
    await expect(forkItem, `Expected fork option inside menu: ${forkMenuText}`).toBeVisible({
      timeout: 5000
    })
    await forkItem.click()
    await d.waitFor(
      'route to switch to forked session',
      () => {
        const cur = routePath(page2)
        return cur.includes('/sessions/') && !cur.endsWith(`/${sessionId}`)
      },
      { timeoutMs: 25000 }
    )
    const forkedSessionId = routePath(page2).split('/').at(-1) ?? null
    expect(forkedSessionId, 'Expected route to switch to a new forked session id').toBeTruthy()
    expect(forkedSessionId).not.toBe(sessionId)
    const fViewport = page2.locator('[data-conversation-scroll-engine]')
    await expect(
      fViewport.getByText(`Echo: [MARK:${m1}]`, { exact: false }).first(),
      `Expected forked session history to include ${m1}`
    ).toBeVisible({ timeout: 15000 })
    const forkHistoryVisible = true
    const fMarker = d.rng.token(`${mode}-fork`)
    await sendAndWaitEcho(d, page2, fMarker)
    const forkReplyOk = true
    const forkAcpSeen = (await d.readAcpEvents()).some((ev) => ev.event === 'session-fork')
    console.log(
      tag,
      'fork result:',
      JSON.stringify({
        forkBtnVisible,
        forkedSessionId,
        forkHistoryVisible,
        forkReplyOk,
        forkAcpSeen,
        startedAboveViewport
      })
    )

    // ------------------------------------------------------------------
    // 2. New tab inside session -> first message -> reply -> survives restart
    // ------------------------------------------------------------------
    await navigateToSession(d, page2, sessionId)
    const newTabBtn = page2.getByRole('button', { name: 'New Tab', exact: true }).first()
    await expect(newTabBtn).toBeVisible({ timeout: 10000 })
    const tabCountBefore = await page2.locator('[role="tab"]').count()
    await newTabBtn.click()
    await d.waitFor(
      `tab count to increase beyond ${tabCountBefore}`,
      async () => (await page2.locator('[role="tab"]').count()) > tabCountBefore,
      { timeoutMs: 10000 }
    )
    const tabMarker = d.rng.token(`${mode}-newtab`)
    await sendAndWaitEcho(d, page2, tabMarker)
    const newTabSessionId = routePath(page2).split('/').at(-1)
    console.log(tag, 'new tab reply ok; route session:', newTabSessionId)

    // Inspect capability cache for fork debugging
    const forkDiag = await page2.evaluate(async () => {
      const w = window as unknown as {
        __LODY_E2E_BRIDGE__?: {
          getState?: () => unknown
          listAgents?: () => unknown
        }
      }
      return {
        hasBridge: Boolean(w.__LODY_E2E_BRIDGE__),
        state: w.__LODY_E2E_BRIDGE__?.getState?.()
      }
    })
    console.log(tag, 'fork diag state:', JSON.stringify(forkDiag))

    // ------------------------------------------------------------------
    // 4a. In-session search finds early message
    // ------------------------------------------------------------------
    await navigateToSession(d, page2, sessionId)
    await page2.keyboard.press('ControlOrMeta+f')
    let searchInput = page2.locator('input[aria-label="Find in session"]:visible').first()
    let inSessionSearchVisible = await searchInput
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true)
      .catch(() => false)
    if (!inSessionSearchVisible) {
      const moreMenuBtn = page2.locator('button[aria-haspopup="menu"]:visible').last()
      if (await moreMenuBtn.isVisible().catch(() => false)) {
        await moreMenuBtn.click()
        const findItem = page2.getByRole('menuitem', { name: /Find in session/i }).first()
        if (await findItem.isVisible().catch(() => false)) {
          await findItem.click()
          searchInput = page2.locator('input[aria-label="Find in session"]:visible').first()
          inSessionSearchVisible = await searchInput
            .waitFor({ state: 'visible', timeout: 3000 })
            .then(() => true)
            .catch(() => false)
        } else {
          await page2.keyboard.press('Escape')
        }
      }
    }
    let inSessionMatchCount = ''
    if (inSessionSearchVisible) {
      await searchInput.fill(earlySearchToken)
      await d
        .waitFor(
          `in-session search match for ${earlySearchToken}`,
          async () => {
            const txt =
              (await page2
                .locator('[role="search"]:visible')
                .first()
                .textContent()
                .catch(() => '')) ?? ''
            return /\b[1-9]\d*\s*\/\s*[1-9]\d*\b/.test(txt)
          },
          { timeoutMs: 8000 }
        )
        .catch(() => undefined)
      inSessionMatchCount =
        (await page2
          .locator('[role="search"]:visible')
          .first()
          .textContent()
          .then((txt) => txt?.match(/\b\d+\s*\/\s*\d+\b/)?.[0] ?? '')
          .catch(() => '')) ?? ''
      await page2.keyboard.press('Escape')
      await page2.keyboard.press('Escape')
    }
    console.log(
      tag,
      'in-session search:',
      JSON.stringify({ inSessionSearchVisible, inSessionMatchCount })
    )

    // 4b. CommandPalette title search & content search
    await d.bridge('navigate', `/${d.workspaceSlug}/chat`)
    await page2.keyboard.press('ControlOrMeta+k')
    const paletteInput = page2
      .locator('[role="dialog"] input, input[placeholder*="Search"]')
      .first()
    await expect(paletteInput).toBeVisible({ timeout: 10000 })
    await paletteInput.fill('Synthetic Session Title')
    const paletteTitleFound = await page2
      .locator('[role="dialog"], [cmdk-root]')
      .getByText('Synthetic Session Title', { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 8000 })
      .then(() => true)
      .catch(() => false)
    await paletteInput.fill(earlySearchToken)
    await observeAbsenceWindow(
      1500,
      'allow async command palette content search results to settle',
      (ev) => d.recordBackendEvent(ev.stage, ev.detail)
    )
    const paletteText =
      (await page2
        .locator('[role="dialog"], [cmdk-root]')
        .first()
        .textContent()
        .catch(() => '')) ?? ''
    const paletteFoundContent =
      paletteText.includes(earlySearchToken) && !/No commands or chats match/i.test(paletteText)
    console.log(
      tag,
      'command palette search:',
      JSON.stringify({ paletteTitleFound, paletteFoundContent, snippet: paletteText.slice(0, 240) })
    )
    const paletteDialog = page2.locator('[role="dialog"], [cmdk-root]')
    await page2.keyboard.press('Escape')
    let escapePresses = 1
    let clearedQueryOnFirstEscape = false
    const closedOnFirstEscape = await paletteDialog
      .first()
      .waitFor({ state: 'hidden', timeout: 3000 })
      .then(() => true)
      .catch(() => false)
    if (!closedOnFirstEscape) {
      const valueAfterFirstEscape = await paletteInput.inputValue().catch(() => null)
      clearedQueryOnFirstEscape = valueAfterFirstEscape === ''
      console.log(
        tag,
        'command palette remained open after 1st Escape:',
        JSON.stringify({ valueAfterFirstEscape, clearedQueryOnFirstEscape })
      )
      await page2.keyboard.press('Escape')
      escapePresses = 2
    }
    const closeReason = clearedQueryOnFirstEscape
      ? 'first Escape cleared the search query and second Escape closed the palette'
      : `${escapePresses} Escape press(es) closed the palette`
    await expect(
      paletteDialog,
      `Command palette dialog must close before sending (${closeReason})`
    ).toBeHidden({ timeout: 5000 })
    await expect
      .poll(
        () =>
          page2.evaluate(() => {
            const overlays = Array.from(
              document.querySelectorAll<HTMLElement>('[style*="z-command-palette"]')
            )
            return overlays.filter((el) => {
              const cs = getComputedStyle(el)
              return (
                cs.display !== 'none' &&
                cs.visibility !== 'hidden' &&
                Number(cs.opacity) > 0 &&
                cs.pointerEvents !== 'none'
              )
            }).length
          }),
        {
          timeout: 5000,
          message: `Command palette backdrop/overlay must dismiss before clicking composer send (${closeReason})`
        }
      )
      .toBe(0)

    // ------------------------------------------------------------------
    // 3. Send failure user paths (entitlement denied, guest role, archived)
    //    + verify blocked subsequent message & recovery after edit/remove
    // ------------------------------------------------------------------
    const missingControls: string[] = []
    if (!d.hasControl('setBillingEntitlement')) missingControls.push('setBillingEntitlement')
    if (!d.hasControl('setMemberRole')) missingControls.push('setMemberRole')
    if (missingControls.length > 0) {
      const reason = `backend=${d.backend} does not configure controlCommands for: ${missingControls.join(', ')}`
      console.log(tag, 'NOT_APPLICABLE:', reason)
      await d.markNotApplicable(reason)
      test.skip(true, `NOT_APPLICABLE: ${reason}`)
    }

    await navigateToSession(d, page2, sessionId)

    // 3a: Entitlement disallowed (checkoutPending: true -> Forbidden).
    await d.invokeControl('setBillingEntitlement', {
      workspaceId: d.workspaceId,
      value: { checkoutPending: true }
    })
    // Both real Convex and mock push reactive billing entitlement updates, surfacing the
    // blocking checkout-pending AlertDialog; assert it appears, click Later, and confirm the
    // dialog and its backdrop are completely dismissed before clicking Send (no force click).
    const checkoutDialog = page2
      .getByRole('alertdialog')
      .filter({ hasText: /Complete checkout to activate this workspace/i })
    await expect(
      checkoutDialog,
      'Expected "Complete checkout to activate this workspace" dialog after setting checkoutPending=true'
    ).toBeVisible({ timeout: 15000 })
    const laterBtn = checkoutDialog.getByRole('button', { name: /^Later$/i })
    await expect(laterBtn).toBeVisible({ timeout: 5000 })
    await laterBtn.click()
    await expect(
      checkoutDialog,
      'Checkout-pending dialog must disappear after clicking Later'
    ).toBeHidden({ timeout: 10000 })
    await expect
      .poll(
        () =>
          page2.evaluate(() => {
            const backdrops = Array.from(
              document.querySelectorAll<HTMLElement>(
                '[data-base-ui-backdrop], [data-dialog-backdrop], [role="alertdialog"]'
              )
            )
            return backdrops.filter((el) => {
              const cs = getComputedStyle(el)
              return (
                cs.display !== 'none' &&
                cs.visibility !== 'hidden' &&
                Number(cs.opacity) > 0 &&
                cs.pointerEvents !== 'none'
              )
            }).length
          }),
        {
          timeout: 10000,
          message:
            'Checkout-pending dialog and backdrop overlay must be gone before clicking composer send'
        }
      )
      .toBe(0)
    const failEntitlementToken = d.rng.token(`${mode}-quota`)
    const composer2 = page2.locator(VISIBLE_COMPOSER_SELECTOR).first()
    const sendBtn2 = page2.locator('[data-testid="composer-send"]:visible').first()
    const viewport2 = page2.locator('[data-conversation-scroll-engine]:visible').first()
    await composer2.fill(`[MARK:${failEntitlementToken}]`)
    await expect(sendBtn2).toBeEnabled({ timeout: 10000 })
    d.recordUiEvent('ui_send_click', { sessionId, marker: failEntitlementToken })
    await sendBtn2.click()
    await d
      .waitFor(
        `entitlement-denied marker=${failEntitlementToken} to remain in composer or viewport`,
        async () => {
          const inComp = (await readComposerText(page2)).includes(failEntitlementToken)
          const inView = await viewport2
            .getByText(failEntitlementToken, { exact: false })
            .count()
            .catch(() => 0)
          return inComp || inView > 0
        },
        { timeoutMs: 8000 }
      )
      .catch(() => undefined)
    await observeAbsenceWindow(
      1500,
      'observe entitlement-denied alert/buttons before clearing entitlement block',
      (ev) => d.recordBackendEvent(ev.stage, ev.detail)
    )
    const quotaComposer = await readComposerText(page2)
    const quotaViewport = await viewport2.getByText(failEntitlementToken, { exact: false }).count()
    const quotaButtons = await viewport2
      .locator('button')
      .allTextContents()
      .then((list) => list.filter((t) => /Edit|Remove|Retry|Continue|Resend/i.test(t)))
      .catch(() => [])
    const quotaAlerts = await page2
      .locator('[role="alert"], [data-sonner-toast]')
      .allTextContents()
      .catch(() => [])
    console.log(
      tag,
      '3a entitlement denied:',
      JSON.stringify({
        inComposer: quotaComposer.includes(failEntitlementToken),
        inViewportCount: quotaViewport,
        quotaButtons,
        quotaAlerts
      })
    )

    // Follow-up message while A is failed/pending.
    const blockedToken = d.rng.token(`${mode}-blocked`)
    await d.invokeControl('setBillingEntitlement', { workspaceId: d.workspaceId, value: null })
    let blockedDeliveredWhileFailed = false
    if (quotaViewport > 0 && !quotaComposer.includes(failEntitlementToken)) {
      await composer2.fill(`[MARK:${blockedToken}]`)
      if (await sendBtn2.isEnabled().catch(() => false)) {
        await sendBtn2.click()
        await observeAbsenceWindow(
          1500,
          'verify follow-up stays blocked while prior failed message remains unresolved',
          (ev) => d.recordBackendEvent(ev.stage, ev.detail)
        )
        blockedDeliveredWhileFailed =
          (await viewport2.getByText(`Echo: [MARK:${blockedToken}]`, { exact: false }).count()) > 0
      }
      // Now remove the failed message and check if blockedToken unblocks!
      const removeBtn = viewport2
        .getByRole('button', { name: /Remove local copy|Remove|Delete/i })
        .last()
      const editBtn = viewport2.getByRole('button', { name: 'Edit', exact: true }).last()
      if (await editBtn.isVisible().catch(() => false)) {
        await editBtn.click()
        await observeAbsenceWindow(500, 'allow edit action to settle', (ev) =>
          d.recordBackendEvent(ev.stage, ev.detail)
        )
      } else if (await removeBtn.isVisible().catch(() => false)) {
        await removeBtn.click()
        await observeAbsenceWindow(500, 'allow remove action to settle', (ev) =>
          d.recordBackendEvent(ev.stage, ev.detail)
        )
      }
    }
    const blockedEchoAfterUnblock = await viewport2
      .getByText(`Echo: [MARK:${blockedToken}]`, { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    console.log(
      tag,
      '3a follow-up blocking:',
      JSON.stringify({ blockedDeliveredWhileFailed, blockedEchoAfterUnblock })
    )

    // 3b: Guest (no write permission) — verify role downgrade behavior.
    await d.invokeControl('setMemberRole', {
      workspaceId: d.workspaceId,
      userId: d.userId,
      role: 'guest'
    })
    const guestToken = d.rng.token(`${mode}-guest`)
    await composer2.fill(`[MARK:${guestToken}]`)
    await observeAbsenceWindow(500, 'allow guest role downgrade to propagate', (ev) =>
      d.recordBackendEvent(ev.stage, ev.detail)
    )
    if (await sendBtn2.isEnabled().catch(() => false)) {
      await sendBtn2.click()
      await observeAbsenceWindow(2000, 'observe guest send refusal without echo', (ev) =>
        d.recordBackendEvent(ev.stage, ev.detail)
      )
    }
    const guestViewportCount = await viewport2.getByText(guestToken, { exact: false }).count()
    const guestEchoCount = await viewport2
      .getByText(`Echo: [MARK:${guestToken}]`, { exact: false })
      .count()
    const guestAlerts = await page2
      .locator('[role="alert"], [data-sonner-toast]')
      .allTextContents()
      .catch(() => [])
    console.log(
      tag,
      '3b guest role send:',
      JSON.stringify({ guestViewportCount, guestEchoCount, guestAlerts })
    )
    await d.invokeControl('setMemberRole', {
      workspaceId: d.workspaceId,
      userId: d.userId,
      role: 'owner'
    })

    // Verify new tab message persisted across another cold restart.
    await d.closeApp()
    const page3 = await d.launch()
    await waitForRuntimeReady(d, page3)
    await navigateToSession(d, page3, sessionId)
    const tabCountAfterRestart = await page3.locator('[role="tab"]').count()
    let tabPersisted = false
    if (tabCountAfterRestart >= 2) {
      await page3.locator('[role="tab"]').nth(1).click()
      tabPersisted = await page3
        .locator('[data-conversation-scroll-engine]:visible')
        .getByText(`Echo: [MARK:${tabMarker}]`, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
    }
    console.log(
      tag,
      'new tab after restart:',
      JSON.stringify({ tabCountAfterRestart, tabPersisted })
    )

    // ------------------------------------------------------------------
    // 3c: Archive session via sidebar context menu, then try sending via
    //     direct navigation back to archived session (if composer is visible)
    // ------------------------------------------------------------------
    await navigateToSession(d, page3, sessionId)
    const projGroup3 = page3
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    const sRow3 = projGroup3.getByText('Synthetic Session Title', { exact: false }).first()
    let archivedSendResult: Record<string, unknown> = { archived: false }
    if (await sRow3.isVisible({ timeout: 10000 }).catch(() => false)) {
      await sRow3.click({ button: 'right' })
      await page3
        .getByRole('menuitem', { name: /Archive/i })
        .first()
        .click()
      await expect(sRow3)
        .toHaveCount(0, { timeout: 10000 })
        .catch(() => undefined)
      await d.bridge('navigate', `/${d.workspaceSlug}/sessions/${sessionId}`)
      await observeAbsenceWindow(1000, 'allow archived session view to settle', (ev) =>
        d.recordBackendEvent(ev.stage, ev.detail)
      )
      const archivedComposerVisible = await page3
        .locator(COMPOSER_SELECTOR)
        .first()
        .isEditable({ timeout: 3000 })
        .catch(() => false)
      const archivedBodyText =
        (await page3
          .locator('main, body')
          .first()
          .textContent()
          .catch(() => '')) ?? ''
      let sentWhileArchived = false
      let archivedError = ''
      let archivedComposerKept = false
      if (archivedComposerVisible) {
        const archToken = d.rng.token(`${mode}-archived`)
        await page3.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${archToken}]`)
        const archSend = page3.getByTestId('composer-send')
        if (await archSend.isEnabled({ timeout: 2000 }).catch(() => false)) {
          sentWhileArchived = true
          await archSend.click()
          await observeAbsenceWindow(1500, 'observe archived-session send rejection', (ev) =>
            d.recordBackendEvent(ev.stage, ev.detail)
          )
          archivedComposerKept = (await readComposerText(page3)).includes(archToken)
          archivedError = (
            await page3
              .locator('[role="alert"], [data-sonner-toast]')
              .allTextContents()
              .catch(() => [])
          ).join(' | ')
        }
      }
      archivedSendResult = {
        archived: true,
        archivedComposerVisible,
        sentWhileArchived,
        archivedComposerKept,
        archivedError,
        showsArchivedBanner: /archived/i.test(archivedBodyText)
      }
    }
    console.log(tag, '3c archived send:', JSON.stringify(archivedSendResult))

    // Summary assertions (keep core invariants strict, report full diagnostic matrix).
    expect(afterSwitchEv?.outcome).toBe('scripted-quick')
    expect(afterRestartEv?.outcome).toBe('scripted-quick')
    expect(menuAfterRestart).toContain('Scripted Quick')
    expect(tabPersisted).toBe(true)
    expect(d.pageErrors).toEqual([])
    console.log(tag, 'projectName:', projectName, 'DONE')
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts(`session-flows-${mode}-failure`, error)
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
}

test('cloud session flows: roost session', async ({}, testInfo) => {
  await runSessionFlowsSuite('roost', testInfo)
})

test('cloud session flows: legacy loro session', async ({}, testInfo) => {
  await runSessionFlowsSuite('loro', testInfo)
})
