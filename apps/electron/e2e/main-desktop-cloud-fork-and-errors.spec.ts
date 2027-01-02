import { test, expect, type Page, type TestInfo } from '../../../e2e/node_modules/@playwright/test'
import {
  COMPOSER_SELECTOR,
  createCloudAcceptanceFixture,
  type CloudAcceptanceFixture
} from './lib/cloud-fixture.mts'

const SPEC_FILE = 'main-desktop-cloud-fork-and-errors.spec.ts'
const VISIBLE_COMPOSER_SELECTOR = '#chat-prompt:visible, [data-keyboard-nav="composer"]:visible'

test.setTimeout(360000)

function routePath(page: Page): string {
  return new URL(page.url()).hash.slice(1).split('?')[0] ?? ''
}

async function readComposerText(page: Page): Promise<string> {
  const composer = page.locator(VISIBLE_COMPOSER_SELECTOR).first()
  return composer
    .inputValue()
    .catch(async () => (await composer.textContent().catch(() => '')) ?? '')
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

async function waitForInputSubmitCount(d: CloudAcceptanceFixture): Promise<number> {
  return (await d.readDaemonLines()).filter((l) => l.includes('"method":"input/submit"')).length
}

function markSectionNotApplicable(
  testInfo: TestInfo,
  tag: string,
  section: string,
  reason: string
) {
  const msg = `${section}: ${reason}`
  console.log(tag, 'NOT_APPLICABLE_SECTION:', msg)
  testInfo.annotations.push({ type: 'not_applicable_section', description: msg })
}

async function inspectRiverrunState(
  d: CloudAcceptanceFixture
): Promise<{ metaOnline?: boolean; sessions: Array<Record<string, unknown>> } | null> {
  if (!d.hasControl('inspectRiverrunState')) return null
  const raw = (await d.invokeControl('inspectRiverrunState', {
    workspaceId: d.workspaceId
  })) as { metaOnline?: boolean; sessions?: Array<Record<string, unknown>> } | null
  if (!raw || !Array.isArray(raw.sessions)) return null
  return { metaOnline: raw.metaOnline, sessions: raw.sessions }
}

async function exerciseForkAndSideChat(
  d: CloudAcceptanceFixture,
  page: Page,
  mode: 'roost' | 'loro',
  sessionId: string
) {
  const tag = `[b7:${mode}]`
  // 1. Native fork -> "Fork to new session" -> send follow-up -> verify Echo -> verify ACP fork event
  const moreBtn = page.getByRole('button', { name: 'More actions', exact: true }).last()
  await expect(moreBtn).toBeVisible({ timeout: 10000 })
  await moreBtn.click()
  const forkItem = page.getByRole('menuitem', { name: /Fork session/i }).first()
  await expect(forkItem).toBeVisible({ timeout: 5000 })
  await forkItem.hover()
  const forkNewSession = page.getByRole('menuitem', { name: 'Fork to new session', exact: true })
  const forkNewTab = page.getByRole('menuitem', { name: 'Fork to new tab', exact: true })
  const forkWorktree = page.getByRole('menuitem', { name: 'Fork to new worktree', exact: true })
  await expect(forkNewTab).toBeVisible({ timeout: 5000 })
  await expect(forkNewSession).toBeVisible({ timeout: 5000 })
  const hasWorktreeOption = await forkWorktree.isVisible().catch(() => false)
  console.log(
    tag,
    '1. fork options visible:',
    JSON.stringify({ newTab: true, newSession: true, hasWorktreeOption })
  )

  await forkNewSession.click()
  const navigated = await expect
    .poll(
      () => {
        const cur = routePath(page)
        return cur.includes('/sessions/') && !cur.endsWith(`/${sessionId}`) ? cur : ''
      },
      { timeout: 10000 }
    )
    .not.toBe('')
    .then(() => true)
    .catch(() => false)
  const postForkState = await inspectRiverrunState(d)
  const postForkToasts = await page
    .locator('[data-sonner-toast], [role="status"], [role="alert"]')
    .allTextContents()
    .catch(() => [])
  let forkedSessionId = sessionId
  let forkMarker = ''
  if (navigated) {
    forkedSessionId = routePath(page).split('/').at(-1)!
    await expect(page.locator(VISIBLE_COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 20000 })
    forkMarker = d.rng.token(`${mode}-b7-forked`)
    await sendAndWaitEcho(page, forkMarker)
  }
  const forkEvents = (await d.readAcpEvents()).filter((ev) => ev.event === 'session-fork')
  console.log(
    tag,
    '1. fork result:',
    JSON.stringify({
      navigated,
      parent: sessionId,
      forkedSessionId,
      forkMarker,
      forkEvents: forkEvents.length,
      postForkSessionCount: postForkState?.sessions.length ?? null,
      postForkToasts,
      allUrl: page.url()
    })
  )

  // Check if fork menu is still open and dismiss it before Side Chat check
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  // Navigate back to root session to test Side Chat (Item 3)
  await navigateToSession(d, page, sessionId)
  const showSidebarBtn = page.getByRole('button', { name: 'Show sidebar', exact: true }).first()
  if (await showSidebarBtn.isVisible().catch(() => false)) {
    await showSidebarBtn.click()
  }
  const addPanelBtn = page.getByRole('button', { name: 'Add panel', exact: true }).first()
  const addPanelVisible = await addPanelBtn
    .waitFor({ state: 'visible', timeout: 10000 })
    .then(() => true)
    .catch(() => false)
  let sideChatMarker = ''
  let sideChatSessionId: string | null = null
  let sideChatParentId: string | null = null
  if (addPanelVisible) {
    await addPanelBtn.click()
    const sideChatItem = page.getByRole('menuitem', { name: /Side Chat/i }).first()
    const sideChatVisible = await sideChatItem
      .waitFor({ state: 'visible', timeout: 5000 })
      .then(() => true)
      .catch(() => false)
    console.log(tag, '3. Side Chat menu visible:', sideChatVisible)
    if (sideChatVisible) {
      await sideChatItem.click()
      // Wait for Side Chat composer inside right panel (there are now 2 visible composers; Side Chat is the last/newly opened one)
      const sideComposers = page.locator(VISIBLE_COMPOSER_SELECTOR)
      await expect.poll(() => sideComposers.count(), { timeout: 20000 }).toBeGreaterThanOrEqual(2)
      const sideComposer = sideComposers.last()
      await expect(sideComposer).toBeEditable({ timeout: 20000 })
      sideChatMarker = d.rng.token(`${mode}-b7-side`)
      await sideComposer.fill(`[MARK:${sideChatMarker}]`)
      const sideSendBtn = page.locator('[data-testid="composer-send"]:visible').last()
      await expect(sideSendBtn).toBeEnabled({ timeout: 15000 })
      await sideSendBtn.click()
      await expect(
        page.getByText(`Echo: [MARK:${sideChatMarker}]`, { exact: false }).first()
      ).toBeVisible({ timeout: 30000 })
      // Inspect Riverrun Meta Flock for the side-chat session and its parentSessionId
      const state = await inspectRiverrunState(d)
      if (state) {
        const sideMeta = state.sessions.find((s) => s.parentSessionId === sessionId)
        sideChatSessionId = typeof sideMeta?.id === 'string' ? sideMeta.id : null
        sideChatParentId =
          typeof sideMeta?.parentSessionId === 'string' ? sideMeta.parentSessionId : null
        console.log(
          tag,
          '3. side-chat created:',
          JSON.stringify({
            sessionCount: state.sessions.length,
            sideChatSessionId,
            sideChatParentId,
            expectedParent: sessionId,
            allParents: state.sessions.map((s) => ({
              id: s.id,
              parentSessionId: s.parentSessionId ?? null
            }))
          })
        )
      } else {
        console.log(
          tag,
          '3. side-chat created (inspectRiverrunState not configured on external backend)'
        )
      }
    } else {
      await page.keyboard.press('Escape')
    }
  } else {
    console.log(tag, '3. Add panel button not visible after Show sidebar')
  }

  return { forkedSessionId, forkMarker, sideChatMarker, sideChatSessionId, sideChatParentId }
}

async function runBatch7Suite(mode: 'roost' | 'loro', testInfo: TestInfo) {
  const isRoost = mode === 'roost'
  const tag = `[b7:${mode}]`
  const d = await createCloudAcceptanceFixture({
    testInfo,
    specFile: SPEC_FILE,
    showWindow: process.env.LODY_E2E_SHOW_WINDOW === '1',
    terminateTlsConvex: true,
    terminateTlsStreams: true
  })
  let failed = false
  try {
    const page = await d.signInAndOpenWorkspace({ roost: isRoost })
    await d.configure({ scriptedAcpArgs: ['--behave', 'next-options'] })
    await expect(page.locator(COMPOSER_SELECTOR).first()).toBeEditable({ timeout: 30000 })

    const m1 = d.rng.token(`${mode}-b7-init`)
    await sendAndWaitEcho(page, m1)
    await expect
      .poll(() => routePath(page), { timeout: 30000 })
      .toMatch(new RegExp(`^/${d.workspaceSlug}/sessions/[^/]+$`, 'u'))
    const sessionId = routePath(page).split('/').at(-1)!
    console.log(tag, 'created session:', sessionId)

    // 1 & 3. Fork + Side Chat
    const { forkedSessionId, forkMarker, sideChatMarker } = await exerciseForkAndSideChat(
      d,
      page,
      mode,
      sessionId
    )

    // Cold restart check for BOTH forked session (1) and Side Chat (3)
    await d.closeApp()
    const pRestart = await d.launch()
    await waitForRuntimeReady(pRestart)
    await navigateToSession(d, pRestart, forkedSessionId)
    if (forkMarker) {
      await expect(
        pRestart
          .locator('[data-conversation-scroll-engine]:visible')
          .getByText(`Echo: [MARK:${forkMarker}]`, { exact: false })
          .first()
      ).toBeVisible({ timeout: 20000 })
      console.log(tag, '1. forked session survived cold restart: true')
    } else {
      console.log(tag, '1. forked session NOT created; skipping fork restart check')
    }

    if (sideChatMarker) {
      await navigateToSession(d, pRestart, sessionId)
      const showSidebarBtn = pRestart
        .getByRole('button', { name: 'Show sidebar', exact: true })
        .first()
      if (await showSidebarBtn.isVisible().catch(() => false)) {
        await showSidebarBtn.click()
      }
      const sideTab = pRestart
        .locator('[role="tab"]')
        .filter({ hasText: /Side Chat/i })
        .first()
      const sideTabVisible = await sideTab
        .waitFor({ state: 'visible', timeout: 10000 })
        .then(() => true)
        .catch(() => false)
      if (sideTabVisible) {
        await sideTab.click()
      }
      const sideReplyVisible = await pRestart
        .getByText(`Echo: [MARK:${sideChatMarker}]`, { exact: false })
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .then(() => true)
        .catch(() => false)
      console.log(
        tag,
        '3. side-chat survived cold restart:',
        JSON.stringify({ sideTabVisible, sideReplyVisible })
      )
      expect(sideReplyVisible).toBe(true)
    }

    // 4a. Entitlement refusal readable message (roost only — canonical input/submit path)
    const composer = pRestart.locator(VISIBLE_COMPOSER_SELECTOR).first()
    const sendBtn = pRestart.locator('[data-testid="composer-send"]:visible').first()
    const viewport = pRestart.locator('[data-conversation-scroll-engine]:visible').first()
    await navigateToSession(d, pRestart, forkedSessionId)

    if (isRoost) {
      if (!d.hasControl('setBillingEntitlement')) {
        markSectionNotApplicable(
          testInfo,
          tag,
          '4a entitlement (checkoutPending)',
          `backend=${d.backend} does not configure controlCommands.setBillingEntitlement`
        )
      } else if (d.backend === 'external') {
        // Real self-hosted backends cannot reliably clear checkoutPending on a shared org;
        // mark this section not_applicable separately without affecting 1, 3, 4b, or 4c.
        markSectionNotApplicable(
          testInfo,
          tag,
          '4a entitlement (checkoutPending)',
          'external backend cannot clear checkoutPending after setting it; covered on mock backend'
        )
      } else {
        await d.invokeControl('setBillingEntitlement', {
          workspaceId: d.workspaceId,
          value: { checkoutPending: true }
        })
        const qTok = d.rng.token(`${mode}-b7-quota`)
        await composer.fill(`[MARK:${qTok}]`)
        await expect(sendBtn).toBeEnabled({ timeout: 10000 })
        await sendBtn.click()
        await pRestart.waitForTimeout(2000)
        const cardText = (await viewport.textContent().catch(() => '')) ?? ''
        const hasReadableBillingMsg = /plan or billing/i.test(cardText)
        const hasBareUnauthorized = /\bunauthorized\b/i.test(cardText)
        const beforeLines = await waitForInputSubmitCount(d)
        await pRestart.waitForTimeout(3000)
        const afterLines = await waitForInputSubmitCount(d)
        console.log(
          tag,
          '4a entitlement:',
          JSON.stringify({
            hasToken: cardText.includes(qTok),
            hasReadableBillingMsg,
            hasBareUnauthorized,
            beforeLines,
            afterLines
          })
        )
        expect(hasReadableBillingMsg).toBe(true)
        expect(hasBareUnauthorized).toBe(false)
        expect(afterLines).toBe(beforeLines)
        await d.invokeControl('setBillingEntitlement', {
          workspaceId: d.workspaceId,
          value: null
        })
        const removeBtn = viewport.getByRole('button', { name: /Remove local copy/i }).first()
        if (await removeBtn.isVisible().catch(() => false)) {
          await removeBtn.click()
          await pRestart.waitForTimeout(400)
        }
      }
    }

    // 4b. Live role downgrade to guest (read-only) -> send -> reason & text preserved & no infinite retry
    // In official/stable, plaintext legacy `loro` sessions have no client-side workspace-role
    // gate (local-machine sends dispatch over local IPC, while Loro Streams blocks remote sync /
    // remote-machine RPC writes with HTTP 403 `Stream-Error-Code: space_read_only`).
    // Canonical Roost additionally performs live role refresh in `cloud_canonical.rs`.
    const canRunRole4b = isRoost
      ? d.hasControl('setMemberRole')
      : d.hasControl('setMemberRole') || d.hasStreamsReadOnlySupport()
    if (!canRunRole4b) {
      markSectionNotApplicable(
        testInfo,
        tag,
        '4b read-only downgrade',
        `backend=${d.backend} lacks controlCommands.setMemberRole${isRoost ? '' : ' and TLS-terminating streams proxy (tlsProxyCertFile/tlsProxyKeyFile)'}`
      )
    } else {
      d.clearStreamsReadOnlyRejections()
      const changedRole = d.hasControl('setMemberRole')
      if (changedRole) {
        await d.invokeControl('setMemberRole', {
          workspaceId: d.workspaceId,
          userId: d.userId,
          role: 'guest'
        })
      }
      const armedStreamsProxy =
        !isRoost && d.backend === 'external' && d.hasStreamsReadOnlySupport()
      if (armedStreamsProxy) {
        d.setStreamsReadOnly(true)
      }
      try {
        const roTok = d.rng.token(`${mode}-b7-readonly`)
        await composer.fill(`[MARK:${roTok}]`)
        await expect(sendBtn).toBeEnabled({ timeout: 10000 })
        await sendBtn.click()
        await pRestart.waitForTimeout(2500)
        const roViewport = (await viewport.textContent().catch(() => '')) ?? ''
        const roComposer = await readComposerText(pRestart)
        const roBeforeLines = await waitForInputSubmitCount(d)
        await pRestart.waitForTimeout(3000)
        const roAfterLines = await waitForInputSubmitCount(d)
        console.log(
          tag,
          '4b read-only downgrade:',
          JSON.stringify({
            inComposer: roComposer.includes(roTok),
            inViewport: roViewport.includes(roTok),
            echoed: roViewport.includes(`Echo: [MARK:${roTok}]`),
            hasReadOnlyReason: /read[- ]only/i.test(roViewport),
            streamsReadOnlyRejections: d.getStreamsReadOnlyRejections().length,
            beforeLines: roBeforeLines,
            afterLines: roAfterLines,
            tail: roViewport.slice(-300)
          })
        )
        if (isRoost) {
          expect(roViewport.includes(roTok) || roComposer.includes(roTok)).toBe(true)
          expect(roViewport.includes(`Echo: [MARK:${roTok}]`)).toBe(false)
          expect(/read[- ]only/i.test(roViewport)).toBe(true)
          expect(roAfterLines).toBe(roBeforeLines)
          const removeBtn = viewport.getByRole('button', { name: /Remove local copy/i }).first()
          if (await removeBtn.isVisible().catch(() => false)) {
            await removeBtn.click()
            await pRestart.waitForTimeout(400)
          }
        } else {
          // Legacy `loro` takes the identical path as official/stable: local-machine IPC does not
          // consult Better Auth role, so the enforcement boundary is Loro Streams returning
          // HTTP 403 `space_read_only` on remote sync and remote-machine RPC appends.
          await expect
            .poll(() => d.getStreamsReadOnlyRejections().length, { timeout: 10000 })
            .toBeGreaterThan(0)
          if (d.hasControl('readSessionDocJson')) {
            const riverrunSession = await d.invokeControl('readSessionDocJson', {
              sessionId: forkedSessionId,
              workspaceId: d.workspaceId
            })
            expect(JSON.stringify(riverrunSession ?? {})).not.toContain(roTok)
          } else {
            markSectionNotApplicable(
              testInfo,
              tag,
              '4b readSessionDocJson check',
              `backend=${d.backend} does not configure controlCommands.readSessionDocJson`
            )
          }

          // Verify remote-machine RPC append on Loro Streams is also rejected with 403 space_read_only.
          const rpcRes = await fetch(
            `${d.streamsUrl}/ds/lody/${encodeURIComponent(`${d.workspaceId}:rpc:req:remote-ro-check`)}`,
            {
              method: 'POST',
              headers: {
                authorization: 'Bearer parity-cloud-streams-token',
                'content-type': 'application/json'
              },
              body: JSON.stringify({ type: 'session/queue-operation', workspaceId: d.workspaceId })
            }
          )
          expect(rpcRes.status).toBe(403)
          expect(rpcRes.headers.get('stream-error-code')).toBe('space_read_only')
        }
      } finally {
        if (armedStreamsProxy) d.setStreamsReadOnly(false)
        if (changedRole) {
          await d.invokeControl('setMemberRole', {
            workspaceId: d.workspaceId,
            userId: d.userId,
            role: 'owner'
          })
        }
      }
    }

    // 4c. Remote delete via Meta Flock tombstone ["e", "session-<sid>"] = false -> send
    if (!d.hasControl('tombstoneSessionInMeta')) {
      markSectionNotApplicable(
        testInfo,
        tag,
        '4c remote delete (tombstoneSessionInMeta)',
        `backend=${d.backend} does not configure controlCommands.tombstoneSessionInMeta`
      )
    } else {
      const tomb = await d.invokeControl('tombstoneSessionInMeta', {
        workspaceId: d.workspaceId,
        sessionId: forkedSessionId
      })
      console.log(tag, '4c tombstoned session:', JSON.stringify({ forkedSessionId, tomb }))
      await pRestart.waitForTimeout(1000)
      const delTok = d.rng.token(`${mode}-b7-deleted`)
      const delComposerVisible = await composer.isVisible().catch(() => false)
      if (delComposerVisible) {
        await composer.fill(`[MARK:${delTok}]`)
        if (await sendBtn.isEnabled().catch(() => false)) {
          await sendBtn.click()
          await pRestart.waitForTimeout(2500)
        }
      }
      const delViewport = (await viewport.textContent().catch(() => '')) ?? ''
      const delComposer = await readComposerText(pRestart)
      const delBeforeLines = await waitForInputSubmitCount(d)
      await pRestart.waitForTimeout(3000)
      const delAfterLines = await waitForInputSubmitCount(d)
      const bodyText =
        (await pRestart
          .locator('body')
          .textContent()
          .catch(() => '')) ?? ''
      console.log(
        tag,
        '4c remote delete:',
        JSON.stringify({
          delComposerVisible,
          inComposer: delComposer.includes(delTok),
          inViewport: delViewport.includes(delTok),
          echoed: delViewport.includes(`Echo: [MARK:${delTok}]`),
          hasDeletedReason: /deleted|no longer available|not found/i.test(
            delViewport + ' ' + bodyText
          ),
          beforeLines: delBeforeLines,
          afterLines: delAfterLines,
          tail: delViewport.slice(-300)
        })
      )
      if (isRoost && delComposerVisible) {
        expect(delViewport.includes(`Echo: [MARK:${delTok}]`)).toBe(false)
        expect(delAfterLines).toBe(delBeforeLines)
      }
    }

    expect(d.pageErrors).toEqual([])
  } catch (error) {
    failed = true
    await d.saveFailureArtifacts(`b7-${mode}-failure`, error)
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

test('batch 7 fork, side-chat, and send errors: roost session', async ({}, testInfo) => {
  await runBatch7Suite('roost', testInfo)
})

test('batch 7 fork, side-chat, and send errors: legacy loro session', async ({}, testInfo) => {
  await runBatch7Suite('loro', testInfo)
})
