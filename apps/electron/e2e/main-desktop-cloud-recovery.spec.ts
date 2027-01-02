import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect, type Page, type TestInfo } from '../../../e2e/node_modules/@playwright/test'
import {
  COMPOSER_SELECTOR,
  createCloudAcceptanceFixture,
  killElectronHard,
  type CloudAcceptanceFixture
} from './lib/cloud-fixture.mts'
import { observeAbsenceWindow } from './lib/diagnostics.mts'

const SPEC_FILE = 'main-desktop-cloud-recovery.spec.ts'

test.setTimeout(300000)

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

async function readComposerText(page: Page): Promise<string> {
  const composer = page.locator(COMPOSER_SELECTOR).first()
  return await composer.inputValue().catch(async () => (await composer.textContent()) ?? '')
}

async function countPrompts(d: CloudAcceptanceFixture, marker: string): Promise<number> {
  return (await d.readAcpEvents()).filter(
    (e) => e.event === 'prompt-start' && e.mode !== 'title' && e.marker === marker
  ).length
}

async function createRecoveryFixture(
  testInfo: TestInfo,
  extra?: { terminateTlsConvex?: boolean }
): Promise<CloudAcceptanceFixture> {
  return createCloudAcceptanceFixture({
    testInfo,
    specFile: SPEC_FILE,
    showWindow: process.env.LODY_E2E_SHOW_WINDOW === '1',
    terminateTlsConvex: extra?.terminateTlsConvex
  })
}

async function runRecoverySuite(mode: 'roost' | 'loro', testInfo: TestInfo) {
  const roost = mode === 'roost'
  const tag = `[recovery:${mode}]`
  const d = await createRecoveryFixture(testInfo)
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost })
    const { projectName } = await d.configure()

    // Create session via real UI composer.
    const composer = page.locator(COMPOSER_SELECTOR).first()
    const sendBtn = page.getByTestId('composer-send')
    const stopBtn = page.getByTestId('composer-stop')
    const initToken = d.rng.token(`${mode}-init`)
    const traceBeforeInit = (await d.readDaemonLines()).length
    await composer.fill(`[MARK:${initToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 15000 })
    d.recordUiEvent('ui_send_click', { marker: initToken })
    await sendBtn.click()

    await d.waitFor(
      `route to transition to created session for marker=${initToken}`,
      () => new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u').test(routePath(page)),
      { timeoutMs: 30000 }
    )
    const sessionId = routePath(page).split('/').at(-1)!
    const viewport = page.locator('[data-conversation-scroll-engine]')
    await d.waitFor(
      `UI reply visible for marker=${initToken}`,
      () =>
        viewport
          .getByText(`Echo: [MARK:${initToken}]`, { exact: false })
          .first()
          .isVisible()
          .catch(() => false),
      { timeoutMs: 30000 }
    )
    d.recordUiEvent('ui_reply_visible', { sessionId, marker: initToken })
    await d.assertSendChannel({
      traceBefore: traceBeforeInit,
      sessionId,
      sessionFormat: mode,
      kind: 'plain',
      label: `${mode}-init`
    })
    if (mode === 'loro') {
      expect(await countPrompts(d, initToken)).toBe(1)
    }
    console.log(tag, 'created session:', sessionId)

    // ------------------------------------------------------------------
    // Scenario 1: Mid-stream cloud disconnect & restore
    // ------------------------------------------------------------------
    const barrierDir = join(d.tmpRoot, d.rng.token(`hold-${mode}`))
    await mkdir(barrierDir, { recursive: true })
    await composer.fill(`[SCRIPTED:HOLD:${barrierDir}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 15000 })
    d.recordUiEvent('ui_send_click', { sessionId, marker: 'hold' })
    await sendBtn.click()

    await d.waitFor(
      'scripted ACP process to enter hold barrier',
      () => existsSync(join(barrierDir, 'entered')),
      { timeoutMs: 25000 }
    )
    await expect(viewport.getByText('Hold started.', { exact: false }).first()).toBeVisible({
      timeout: 20000
    })
    await expect(stopBtn).toBeVisible({ timeout: 10000 })

    const droppedBefore = d.proxy.getDroppedOrRejected()
    d.proxy.setOffline(true, 'mid-stream-disconnect')
    await d.waitFor(
      'proxy to drop or reject at least one socket during mid-stream disconnect',
      () => d.proxy.getDroppedOrRejected() > droppedBefore,
      { timeoutMs: 15000 }
    )
    const droppedDuring = d.proxy.getDroppedOrRejected() - droppedBefore
    console.log(tag, 'S1 offline dropped/rejected sockets:', droppedDuring)

    d.proxy.setOffline(false, 'mid-stream-restore')
    await writeFile(join(barrierDir, 'release'), '', 'utf8')
    await d.waitFor(
      'UI to show "Hold released." after restoring network',
      () =>
        viewport
          .getByText('Hold released.', { exact: false })
          .first()
          .isVisible()
          .catch(() => false),
      { timeoutMs: 30000 }
    )
    await expect(stopBtn).toHaveCount(0, { timeout: 20000 })
    await expect(sendBtn).toBeVisible({ timeout: 10000 })

    const holdStartedCount = await viewport.getByText('Hold started.', { exact: false }).count()
    const holdReleasedCount = await viewport.getByText('Hold released.', { exact: false }).count()
    console.log(
      tag,
      'S1 counts:',
      JSON.stringify({ holdStartedCount, holdReleasedCount, droppedDuring })
    )
    expect(droppedDuring).toBeGreaterThan(0)
    expect(holdStartedCount).toBe(1)
    expect(holdReleasedCount).toBe(1)

    // ------------------------------------------------------------------
    // Scenario 5: Archive / rename while offline -> check rollback + feedback
    // ------------------------------------------------------------------
    const projectGroup = page
      .locator('[data-local-project-sortable-id]')
      .filter({ hasText: projectName })
      .first()
    const sessionRow = projectGroup.getByText('Synthetic Session Title', { exact: false }).first()
    const sessionRowById = projectGroup.locator(`[data-sidebar-session-id="${sessionId}"]`).first()
    await expect(sessionRow).toBeVisible({ timeout: 15000 })

    // 5a: Rename while offline.
    d.proxy.setOffline(true, 'rename-offline')
    await sessionRow.click({ button: 'right' })
    const renameItem = page.getByRole('menuitem', { name: /Rename/i }).first()
    const renameVisible = await renameItem.isVisible().catch(() => false)
    if (renameVisible) {
      await renameItem.click()
      const renameInput = page.locator('[role="dialog"] textarea').first()
      await expect(renameInput).toBeVisible({ timeout: 5000 })
      const offlineTitle = `Offline Rename ${mode}`
      await renameInput.fill(offlineTitle)
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      // The rename dialog closes synchronously before onRename finishes updating the row,
      // and empty [role="status"] live regions exist continuously; wait for either the
      // renamed title on the row or a non-empty toast/alert instead of !dialogOpen.
      await d.waitFor(
        'offline rename outcome (sidebar row updated or non-empty toast/alert shown)',
        async () => {
          const rowText = (await sessionRowById.textContent().catch(() => '')) ?? ''
          if (rowText.includes(offlineTitle)) return true
          const nonEmptyToasts = await page
            .locator('[data-sonner-toast], [role="alert"]')
            .allTextContents()
            .catch(() => [])
          return nonEmptyToasts.some((text) => text.trim().length > 0)
        },
        { timeoutMs: 10000 }
      )
      const toastsAfterRename = await page
        .locator('[data-sonner-toast], [role="status"], [role="alert"]')
        .allTextContents()
      const renamedVisibleOffline = await projectGroup
        .getByText(offlineTitle, { exact: false })
        .count()
      const origVisibleOffline = await projectGroup
        .getByText('Synthetic Session Title', { exact: false })
        .count()
      console.log(
        tag,
        'S5a rename while offline:',
        JSON.stringify({ toastsAfterRename, renamedVisibleOffline, origVisibleOffline })
      )
      if (
        await page
          .locator('[role="dialog"]')
          .isVisible()
          .catch(() => false)
      ) {
        await page.keyboard.press('Escape')
      } else if (renamedVisibleOffline > 0) {
        d.proxy.setOffline(false, 'rename-restore')
        const renamedRow = projectGroup.getByText(offlineTitle, { exact: false }).first()
        await expect(renamedRow).toBeVisible({ timeout: 10000 })
        await renamedRow.click({ button: 'right' })
        await page
          .getByRole('menuitem', { name: /Rename/i })
          .first()
          .click()
        const restoreInput = page.locator('[role="dialog"] textarea').first()
        await restoreInput.fill('Synthetic Session Title')
        await page.getByRole('button', { name: 'Save', exact: true }).click()
        await expect(
          projectGroup.getByText('Synthetic Session Title', { exact: false }).first()
        ).toBeVisible({ timeout: 10000 })
        d.proxy.setOffline(true, 'archive-offline')
      }
    } else {
      await page.keyboard.press('Escape')
      console.log(tag, 'S5a rename menu item not visible')
    }

    // 5b: Archive while offline.
    await sessionRow.click({ button: 'right' })
    const archiveItem = page.getByRole('menuitem', { name: /Archive/i }).first()
    await expect(archiveItem).toBeVisible({ timeout: 5000 })
    await archiveItem.click()
    // Observe offline archive feedback window before restoring connectivity.
    await observeAbsenceWindow(
      1500,
      'observe whether offline archive rolls back or emits an alert before restoring network',
      (ev) => d.recordBackendEvent(ev.stage, ev.detail)
    )
    const toastAfterArchiveOffline = await page
      .locator('[data-sonner-toast], [role="status"], [role="alert"]')
      .allTextContents()
    const rowCountDuringOffline = await projectGroup
      .getByText('Synthetic Session Title', { exact: false })
      .count()
    console.log(
      tag,
      'S5b archive while offline:',
      JSON.stringify({ toastAfterArchiveOffline, rowCountDuringOffline })
    )
    d.proxy.setOffline(false, 'archive-restore')
    // Wait until backend sees a new connection open or new traffic bytes after reconnect.
    // (TCP_OPEN is logged immediately on accept so long-lived streams do not hang until close.)
    const reqCountOnRestore = d.proxy.getRequestLog().length
    const bytesOnRestore = d.getTrafficBytes()
    await d.waitFor(
      'client to reconnect (new connection open or traffic bytes after archive restore)',
      () =>
        d.proxy.getRequestLog().length > reqCountOnRestore || d.getTrafficBytes() > bytesOnRestore,
      { timeoutMs: 15000 }
    )
    const rowCountAfterRestore = await projectGroup
      .getByText('Synthetic Session Title', { exact: false })
      .count()
    console.log(tag, 'S5b archive after restore rowCount:', rowCountAfterRestore)
    if (rowCountAfterRestore === 0) {
      await d.bridge('navigate', `/${d.workspaceSlug}/archive`)
      const restoreBtn = page.getByRole('button', { name: /Restore/i }).first()
      await expect(restoreBtn).toBeVisible({ timeout: 15000 })
      await restoreBtn.click()
      await navigateToSession(page, d, sessionId)
    }

    // ------------------------------------------------------------------
    // Scenario 3: Kill lody-app-server while running -> auto-recover & send
    // ------------------------------------------------------------------
    const oldPid = await d.readAppServerPid()
    console.log(tag, 'S3 killing lody-app-server pid:', oldPid)
    expect(oldPid).not.toBeNull()
    const killStartedAt = Date.now()
    process.kill(oldPid!, 'SIGKILL')

    await d.waitFor(
      `lody-app-server to restart with a new pid (oldPid=${oldPid}) and bridgeReady`,
      async () => {
        const curPid = await d.readAppServerPid()
        const status = await d
          .invoke<{ active?: boolean; bridgeReady?: boolean }>('app.getAppServerBridgeStatus')
          .catch(() => null)
        return Boolean(
          curPid !== null && curPid !== oldPid && status?.active && status?.bridgeReady
        )
      },
      { timeoutMs: 45000 }
    )
    const newPid = await d.readAppServerPid()
    console.log(tag, 'S3 recovered new pid:', newPid, 'elapsedMs:', Date.now() - killStartedAt)

    await expect(composer).toBeEditable({ timeout: 20000 })
    const afterKillToken = d.rng.token(`${mode}-afterkill`)
    await composer.fill(`[MARK:${afterKillToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 15000 })
    d.recordUiEvent('ui_send_click', { sessionId, marker: afterKillToken })
    await sendBtn.click()
    await d.waitFor(
      `UI reply visible after app-server kill for marker=${afterKillToken}`,
      () =>
        viewport
          .getByText(`Echo: [MARK:${afterKillToken}]`, { exact: false })
          .first()
          .isVisible()
          .catch(() => false),
      { timeoutMs: 35000 }
    )
    d.recordUiEvent('ui_reply_visible', { sessionId, marker: afterKillToken })
    const s3AcpMatches = (await d.readAcpEvents()).filter(
      (ev) => ev.event === 'prompt-start' && ev.mode === 'reply' && ev.marker === afterKillToken
    )
    console.log(tag, 'S3 after-kill promptCount:', s3AcpMatches.length)
    expect(s3AcpMatches.length).toBe(1)

    // ------------------------------------------------------------------
    // Scenario 2: Send while offline -> restore -> delivered once
    // ------------------------------------------------------------------
    const offlineToken = d.rng.token(`${mode}-offline`)
    d.proxy.setOffline(true, 'send-offline')
    await composer.fill(`[MARK:${offlineToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 10000 })
    d.recordUiEvent('ui_send_click', { sessionId, marker: offlineToken })
    await sendBtn.click()
    await d.waitFor(
      `offline message marker=${offlineToken} to stay visible in composer or viewport`,
      async () => {
        const inComp = (await readComposerText(page)).includes(offlineToken)
        const inView = await viewport
          .getByText(`[MARK:${offlineToken}]`, { exact: false })
          .count()
          .catch(() => 0)
        return inComp || inView > 0
      },
      { timeoutMs: 10000 }
    )

    const s2ComposerWhileOffline = await readComposerText(page)
    const s2ViewportWhileOffline = await viewport
      .getByText(`[MARK:${offlineToken}]`, { exact: false })
      .count()
    console.log(
      tag,
      'S2 while offline:',
      JSON.stringify({
        inComposer: s2ComposerWhileOffline.includes(offlineToken),
        inViewportCount: s2ViewportWhileOffline
      })
    )
    expect(s2ComposerWhileOffline.includes(offlineToken) || s2ViewportWhileOffline > 0).toBe(true)

    d.proxy.setOffline(false, 'send-restore')
    let s2AutoDelivered = true
    let s2ContinueSendingWorked: boolean | null = null
    let s2EditResendWorked: boolean | null = null
    let s2MessageLostAfterEdit = false
    try {
      await d.waitFor(
        `auto-delivery reply visible for offline marker=${offlineToken}`,
        () =>
          viewport
            .getByText(`Echo: [MARK:${offlineToken}]`, { exact: false })
            .first()
            .isVisible()
            .catch(() => false),
        { timeoutMs: 15000 }
      )
      d.recordUiEvent('ui_reply_visible', { sessionId, marker: offlineToken })
    } catch {
      s2AutoDelivered = false
      const retryBtn = page.getByRole('button', { name: /Continue sending|Retry|Resend/i }).first()
      const retryVisible = await retryBtn.isVisible().catch(() => false)
      const viewportErrText = await viewport
        .locator('[role="alert"], button')
        .allTextContents()
        .catch(() => [])
      console.log(
        tag,
        'S2 did NOT auto-deliver; retryBtnVisible:',
        retryVisible,
        'alerts/buttons:',
        JSON.stringify(viewportErrText.filter((t) => t.trim().length > 0))
      )
      if (retryVisible) {
        await retryBtn.click()
        try {
          await d.waitFor(
            `retry reply visible for offline marker=${offlineToken}`,
            () =>
              viewport
                .getByText(`Echo: [MARK:${offlineToken}]`, { exact: false })
                .first()
                .isVisible()
                .catch(() => false),
            { timeoutMs: 8000 }
          )
          d.recordUiEvent('ui_reply_visible', { sessionId, marker: offlineToken })
          s2ContinueSendingWorked = true
        } catch {
          s2ContinueSendingWorked = false
          const editBtn = page.getByRole('button', { name: 'Edit', exact: true }).first()
          if (await editBtn.isVisible().catch(() => false)) {
            await editBtn.click()
            await d
              .waitFor(
                `edit button to restore marker=${offlineToken} into composer`,
                async () => (await readComposerText(page)).includes(offlineToken),
                { timeoutMs: 5000 }
              )
              .catch(() => undefined)
            const afterEditComposer = await readComposerText(page)
            const afterEditViewport = await viewport
              .getByText(offlineToken, { exact: false })
              .count()
            s2EditResendWorked = afterEditComposer.includes(offlineToken)
            s2MessageLostAfterEdit = !s2EditResendWorked && afterEditViewport === 0
            if (s2EditResendWorked) {
              await expect(sendBtn).toBeEnabled({ timeout: 5000 })
              await sendBtn.click()
              await expect(
                viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
              ).toBeVisible({ timeout: 30000 })
              d.recordUiEvent('ui_reply_visible', { sessionId, marker: offlineToken })
            }
          }
        }
      } else if ((await readComposerText(page)).includes(offlineToken)) {
        await sendBtn.click()
        await expect(
          viewport.getByText(`Echo: [MARK:${offlineToken}]`, { exact: false }).first()
        ).toBeVisible({ timeout: 30000 })
        d.recordUiEvent('ui_reply_visible', { sessionId, marker: offlineToken })
      }
    }
    const s2AcpMatches = (await d.readAcpEvents()).filter(
      (ev) => ev.event === 'prompt-start' && ev.mode === 'reply' && ev.marker === offlineToken
    )
    console.log(
      tag,
      'S2 delivered:',
      JSON.stringify({
        autoDelivered: s2AutoDelivered,
        continueSendingWorked: s2ContinueSendingWorked,
        editResendWorked: s2EditResendWorked,
        messageLostAfterEdit: s2MessageLostAfterEdit,
        acpPromptCount: s2AcpMatches.length
      })
    )

    // ------------------------------------------------------------------
    // Scenario 4: Force-close app (SIGKILL) right after message is committed to IndexedDB while offline
    // ------------------------------------------------------------------
    const sigkillToken = d.rng.token(`${mode}-sigkill`)
    const idbDbName = mode === 'roost' ? 'lody-cloud-canonical-inputs-v1' : 'lody-session-inputs-v1'
    d.proxy.setOffline(true, 'sigkill-offline')
    await composer.fill(`[MARK:${sigkillToken}]`)
    await expect(sendBtn).toBeEnabled({ timeout: 10000 })
    const clickAtMs = Date.now()
    d.recordUiEvent('ui_send_click', { sessionId, marker: sigkillToken })
    await sendBtn.click()
    // Measure optimistic UI display -> durable IndexedDB commit gap, and wait for the IDB row
    // to be readable after transaction completion before SIGKILL.
    const uiVisibleAtMs = await d.waitFor(
      `optimistic UI display for marker=${sigkillToken}`,
      async () => {
        const inView = await viewport
          .getByText(sigkillToken, { exact: false })
          .count()
          .catch(() => 0)
        return inView > 0 ? Date.now() : 0
      },
      { timeoutMs: 10000, pollMs: 5 }
    )
    const idbCommittedAtMs = await d.waitFor(
      `IndexedDB commit in ${idbDbName}.inputs for marker=${sigkillToken}`,
      async () => {
        const found = await page
          .evaluate(
            async ({ dbName, marker }) => {
              return await new Promise<boolean>((resolve) => {
                const openReq = indexedDB.open(dbName)
                openReq.onerror = () => resolve(false)
                openReq.onsuccess = () => {
                  const db = openReq.result
                  if (!db.objectStoreNames.contains('inputs')) {
                    db.close()
                    resolve(false)
                    return
                  }
                  const tx = db.transaction('inputs', 'readonly')
                  const req = tx.objectStore('inputs').getAll()
                  req.onerror = () => {
                    db.close()
                    resolve(false)
                  }
                  req.onsuccess = () => {
                    const hit = (req.result ?? []).some((row) =>
                      JSON.stringify(row).includes(marker)
                    )
                    db.close()
                    resolve(hit)
                  }
                }
              })
            },
            { dbName: idbDbName, marker: sigkillToken }
          )
          .catch(() => false)
        return found ? Date.now() : 0
      },
      { timeoutMs: 10000, pollMs: 5 }
    )
    console.log(
      tag,
      'S4 UI->IDB commit gap:',
      JSON.stringify({
        dbName: idbDbName,
        clickToUiMs: uiVisibleAtMs - clickAtMs,
        uiToIdbMs: idbCommittedAtMs - uiVisibleAtMs,
        clickToIdbMs: idbCommittedAtMs - clickAtMs
      })
    )
    await killElectronHard(d.app!)
    d.app = undefined

    d.proxy.setOffline(false, 'sigkill-restore')
    const page2 = await d.launch({ allowOrphanCleanup: true })
    await d.waitFor(
      'renderer runtimeReady after SIGKILL restart',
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
    await navigateToSession(page2, d, sessionId)
    const viewport2 = page2.locator('[data-conversation-scroll-engine]')
    await d
      .waitFor(
        `sigkill marker=${sigkillToken} to appear in composer or viewport after restart`,
        async () => {
          const inComp = (await readComposerText(page2)).includes(sigkillToken)
          const inView = await viewport2
            .getByText(sigkillToken, { exact: false })
            .count()
            .catch(() => 0)
          return inComp || inView > 0
        },
        { timeoutMs: 30000 }
      )
      .catch(() => undefined)
    const s4InComposer = (await readComposerText(page2)).includes(sigkillToken)
    const s4InViewport = await viewport2.getByText(sigkillToken, { exact: false }).count()
    let s4ScrollState: {
      scrollTop: number
      scrollHeight: number
      clientHeight: number
      distanceFromBottom: number
      atBottom: boolean
    } | null = null
    if (s4InViewport > 0) {
      s4ScrollState = await d
        .waitFor(
          `viewport scrolled to bottom for marker=${sigkillToken} after SIGKILL restart`,
          async () => {
            const metrics = await viewport2
              .evaluate((el) => {
                const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
                return {
                  scrollTop: el.scrollTop,
                  scrollHeight: el.scrollHeight,
                  clientHeight: el.clientHeight,
                  distanceFromBottom,
                  atBottom: distanceFromBottom <= 48
                }
              })
              .catch(() => null)
            return metrics && metrics.atBottom ? metrics : null
          },
          { timeoutMs: 15000 }
        )
        .catch(async () =>
          viewport2
            .evaluate((el) => {
              const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
              return {
                scrollTop: el.scrollTop,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                distanceFromBottom,
                atBottom: distanceFromBottom <= 48
              }
            })
            .catch(() => null)
        )
    }
    const s4AcpMatches = (await d.readAcpEvents()).filter(
      (ev) => ev.event === 'prompt-start' && ev.mode === 'reply' && ev.marker === sigkillToken
    )
    console.log(
      tag,
      'S4 after SIGKILL + restart:',
      JSON.stringify({
        inComposer: s4InComposer,
        inViewportCount: s4InViewport,
        acpPromptCount: s4AcpMatches.length,
        scroll: s4ScrollState
      })
    )

    expect(s2AcpMatches.length).toBe(1)
    expect(s4InComposer || s4InViewport > 0).toBe(true)
    expect(s4AcpMatches.length).toBeLessThanOrEqual(1)
    expect(d.pageErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts(`recovery-${mode}-failure`, error)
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

test('cloud disconnect and fault recovery: roost session', async ({}, testInfo) => {
  await runRecoverySuite('roost', testInfo)
})

test('cloud disconnect and fault recovery: legacy loro session', async ({}, testInfo) => {
  await runRecoverySuite('loro', testInfo)
})

async function withDesktop(
  testInfo: TestInfo,
  options: { roost: boolean },
  body: (
    d: CloudAcceptanceFixture,
    page: Page,
    send: (text: string, marker?: string) => Promise<void>
  ) => Promise<void>
) {
  const d = await createRecoveryFixture(testInfo)
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: options.roost })
    await d.configure()
    await body(d, page, async (text, marker) => {
      await page.locator(COMPOSER_SELECTOR).first().fill(text)
      await expect(page.getByTestId('composer-send')).toBeEnabled({ timeout: 15000 })
      d.recordUiEvent('ui_send_click', { marker })
      await page.getByTestId('composer-send').click()
    })
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts('failed', error)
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

function withRoostDesktop(
  testInfo: TestInfo,
  body: (
    d: CloudAcceptanceFixture,
    page: Page,
    send: (text: string, marker?: string) => Promise<void>
  ) => Promise<void>
) {
  return withDesktop(testInfo, { roost: true }, body)
}

async function runApprovalsDisconnectTest(testInfo: TestInfo, roost: boolean) {
  return withDesktop(testInfo, { roost }, async (d, page, send) => {
    const view = page.locator('[data-conversation-scroll-engine]')
    const seedMarker = d.rng.token('seed')
    await send(`[MARK:${seedMarker}]`, seedMarker)
    await d.waitFor(
      `UI reply visible for marker=${seedMarker}`,
      () =>
        view
          .getByText(`Echo: [MARK:${seedMarker}]`)
          .first()
          .isVisible()
          .catch(() => false),
      { timeoutMs: 30000 }
    )
    d.recordUiEvent('ui_reply_visible', { marker: seedMarker })
    for (const [base, name, outcome] of [
      ['allow', /^Allow/iu, 'allow-once'],
      ['reject', /^(Reject|Deny)/iu, 'reject-once']
    ] as const) {
      const marker = d.rng.token(base)
      await send(`[SCRIPTED:PERMISSION:Approve edit] [MARK:${marker}]`, marker)
      const button = page.getByRole('button', { name }).first()
      await expect(button).toBeVisible({ timeout: 25000 })
      const droppedBefore = d.proxy.getDroppedOrRejected()
      d.proxy.setOffline(true, `permission-${base}-offline`)
      await d.waitFor(
        `proxy to drop or reject connection during ${base} permission disconnect`,
        () => d.proxy.getDroppedOrRejected() > droppedBefore,
        { timeoutMs: 15000 }
      )
      // Hold offline briefly to verify pending approval UI does not disappear during disconnect.
      await observeAbsenceWindow(
        2000,
        `verify ${base} approval stays visible while disconnected`,
        (ev) => d.recordBackendEvent(ev.stage, ev.detail)
      )
      d.proxy.setOffline(false, `permission-${base}-restore`)
      await expect(button).toBeVisible({ timeout: 15000 })
      await button.click()
      await expect(button).toBeHidden({ timeout: 10000 })
      await d.waitFor(
        `ACP permission-outcome=${outcome} for marker=${marker}`,
        async () => {
          const ev = (await d.readAcpEvents()).find(
            (e) => e.event === 'permission-outcome' && e.marker === marker
          )
          return ev?.outcome === outcome
        },
        { timeoutMs: 15000 }
      )
      const outcomes = (await d.readAcpEvents()).filter(
        (e) => e.event === 'permission-outcome' && e.marker === marker
      )
      expect(outcomes).toHaveLength(1)
      expect(outcomes[0]?.outcome).toBe(outcome)
      await expect(page.getByTestId('composer-stop')).toHaveCount(0, { timeout: 20000 })
    }
  })
}

async function runNewConversationDisconnectTest(
  testInfo: TestInfo,
  roost: boolean,
  cut: 'before' | 'during'
) {
  const mode = roost ? 'roost' : 'loro'
  return withDesktop(testInfo, { roost }, async (d, page, send) => {
    const marker = d.rng.token('new-offline')
    const traceBeforeCreate = (await d.readDaemonLines()).length
    const droppedBefore = d.proxy.getDroppedOrRejected()
    if (cut === 'before') d.proxy.setOffline(true, 'new-conv-before-send')
    await send(`[MARK:${marker}]`, marker)
    if (cut === 'during') {
      // Event-driven disconnect: wait until the first proxy request after clicking Send or immediate cut.
      d.proxy.armRule({
        id: 'cut-during-new-conv',
        match: { kind: 'http' },
        afterCount: 1,
        count: 1,
        action: 'drop_socket'
      })
      await d
        .waitFor(
          'event-driven disconnect rule to fire during new conversation create',
          () => d.proxy.getFaultLog().some((f) => f.ruleId === 'cut-during-new-conv'),
          { timeoutMs: 10000 }
        )
        .catch(() => undefined)
      d.proxy.setOffline(true, 'new-conv-during-send')
    }
    await d.waitFor(
      'proxy to observe at least one dropped/rejected connection while offline',
      () => d.proxy.getDroppedOrRejected() > droppedBefore,
      { timeoutMs: 15000 }
    )
    d.proxy.setOffline(false, 'new-conv-restore')
    await d.waitFor(
      `ACP prompt-start count=1 for marker=${marker}`,
      async () => (await countPrompts(d, marker)) === 1,
      { timeoutMs: 60000 }
    )
    await d.waitFor(
      `UI reply visible for marker=${marker}`,
      () =>
        page
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${marker}]`)
          .first()
          .isVisible()
          .catch(() => false),
      { timeoutMs: 20000 }
    )
    d.recordUiEvent('ui_reply_visible', { marker })
    const currentSessionId = routePath(page).split('/').at(-1)
    await d.assertSendChannel({
      traceBefore: traceBeforeCreate,
      sessionId: currentSessionId,
      sessionFormat: mode,
      kind: 'plain',
      label: `new-conv-${mode}-${cut}-roleless`
    })
    // Verify a subsequent turn on the existing role-less session also stays on its expected channel.
    const followupMarker = d.rng.token('followup-roleless')
    const traceBeforeFollowup = (await d.readDaemonLines()).length
    await send(`[MARK:${followupMarker}]`, followupMarker)
    await d.waitFor(
      `ACP prompt-start count=1 for followup marker=${followupMarker}`,
      async () => (await countPrompts(d, followupMarker)) === 1,
      { timeoutMs: 60000 }
    )
    await d.assertSendChannel({
      traceBefore: traceBeforeFollowup,
      sessionId: currentSessionId,
      sessionFormat: mode,
      kind: 'plain',
      label: `followup-${mode}-${cut}-roleless`
    })
    // Explicit absence window: verify no duplicate prompt fires after recovery settles.
    await observeAbsenceWindow(
      5000,
      `verify no duplicate prompt-start fires for marker=${marker} after recovery`,
      (ev) => d.recordBackendEvent(ev.stage, ev.detail)
    )
    expect(await countPrompts(d, marker)).toBe(1)
    expect(await countPrompts(d, followupMarker)).toBe(1)
  })
}

test('approvals in a conversation created this run survive a disconnect and reach the agent', ({}, testInfo) =>
  runApprovalsDisconnectTest(testInfo, true))

test('approvals in a legacy loro conversation survive a disconnect and reach the agent', ({}, testInfo) =>
  runApprovalsDisconnectTest(testInfo, false))

for (const cut of ['before', 'during'] as const) {
  test(`a new conversation started ${cut} a disconnect is delivered exactly once`, ({}, testInfo) =>
    runNewConversationDisconnectTest(testInfo, true, cut))

  test(`a new legacy loro conversation started ${cut} a disconnect is delivered exactly once`, ({}, testInfo) =>
    runNewConversationDisconnectTest(testInfo, false, cut))
}

test('transient visibility outage on cold start recovers automatically without latching native_doc_read_denied', async ({}, testInfo) => {
  const d = await createRecoveryFixture(testInfo, { terminateTlsConvex: true })
  let failed = false
  let notApplicable = false
  try {
    if (!d.hasVisibilityBlockSupport()) {
      notApplicable = true
      const reason =
        'external backend does not configure tlsProxyCertFile/tlsProxyKeyFile required for /api/query 503 injection'
      await d.markNotApplicable(reason)
      test.skip(true, `NOT_APPLICABLE: ${reason}`)
    }
    d.proxy.setBlockVisibility(true)
    const page = await d.signInAndOpenWorkspace({ roost: true })
    await d.configure()
    const marker = d.rng.token('vis-outage')
    await page.locator(COMPOSER_SELECTOR).first().fill(`[MARK:${marker}]`)
    await expect(page.getByTestId('composer-send')).toBeEnabled({ timeout: 15000 })
    d.recordUiEvent('ui_send_click', { marker })
    await page.getByTestId('composer-send').click()

    await d.waitFor(
      'proxy to block at least one visibility query with 503',
      () => d.proxy.getBlockedVisibilityHits() > 0,
      { timeoutMs: 25000 }
    )
    // While visibility cannot be verified, execution and reads stay fail-closed
    // without latching terminal native_doc_read_denied.
    expect(await countPrompts(d, marker)).toBe(0)

    const bodyWhileBlocked = await page
      .locator('body')
      .innerText()
      .catch(() => '')
    expect(bodyWhileBlocked).not.toContain('native_doc_read_denied')
    const consoleDenied = d.consoleLines.filter((line) => line.includes('native_doc_read_denied'))
    expect(consoleDenied).toEqual([])

    d.proxy.setBlockVisibility(false)
    await d.waitFor(
      `ACP prompt-start count=1 after visibility outage lifts for marker=${marker}`,
      async () => (await countPrompts(d, marker)) === 1,
      { timeoutMs: 35000 }
    )
    await d.waitFor(
      `UI reply visible after visibility outage lifts for marker=${marker}`,
      () =>
        page
          .locator('[data-conversation-scroll-engine]')
          .getByText(`Echo: [MARK:${marker}]`)
          .first()
          .isVisible()
          .catch(() => false),
      { timeoutMs: 35000 }
    )
    d.recordUiEvent('ui_reply_visible', { marker })
    expect(await countPrompts(d, marker)).toBe(1)
    expect(d.consoleLines.filter((line) => line.includes('native_doc_read_denied'))).toEqual([])
  } catch (error) {
    if (!notApplicable) {
      failed = true
      await d.saveFailureArtifacts('failure-visibility-outage', error)
    }
    throw error
  } finally {
    const { strayPids } = await d.dispose(failed)
    if (!failed && !notApplicable) {
      expect(
        strayPids,
        `Stray processes remained after teardown: ${JSON.stringify(strayPids)}`
      ).toEqual([])
    }
  }
})
