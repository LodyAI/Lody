import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, type Locator, type Page } from '../../../e2e/node_modules/@playwright/test'

export interface QueueEditAcpEvent {
  pid: number
  event: string
  session_id?: string
  mode?: string
  marker?: string
  outcome?: string
  stop_reason?: string
}

export interface QueueEditHoldTurn {
  barrier: string
  marker: string
  acpSessionId: string
}

export interface QueueMarkerRow {
  id: string
  marker: string
}

/**
 * Exact `data-testid` selectors aligned with `QueuePanel.tsx` / `queue-edit.ts`.
 */
export interface QueueEditSelectors {
  editButton: (row: Locator) => Locator
  editorContainer: (row: Locator) => Locator
  editor: (row: Locator) => Locator
  saveButton: (row: Locator) => Locator
  cancelButton: (row: Locator) => Locator
  discardButton: (row: Locator) => Locator
  validationNotice: (row: Locator) => Locator
}

export const DEFAULT_QUEUE_EDIT_SELECTORS: QueueEditSelectors = {
  editButton: (row) => row.getByTestId('next-queue-edit'),
  editorContainer: (row) => row.getByTestId('next-queue-editor'),
  editor: (row) => row.getByTestId('next-queue-edit-input'),
  saveButton: (row) => row.getByTestId('next-queue-edit-save'),
  cancelButton: (row) => row.getByTestId('next-queue-edit-cancel'),
  discardButton: (row) => row.getByTestId('next-queue-edit-discard'),
  validationNotice: (row) => row.locator('.nx-queue-item-notice[data-tone="warning"]')
}

export interface VerifyNextQueueEditOptions {
  page: Page
  startHoldTurn: (tag: string) => Promise<QueueEditHoldTurn>
  readQueueMarkers: () => Promise<QueueMarkerRow[]>
  readAcpEvents: () => Promise<QueueEditAcpEvent[]>
  countMessagesContaining: (needle: string) => Promise<number>
  selectors?: Partial<QueueEditSelectors>
}

/**
 * E2E verification for S3 queue item editing (`editStart` / `editCancel` / `editSave`)
 * aligned with `QueuePanel.tsx`, `queue-edit.ts`, and `queue-contract.md`.
 * Verifies lock state, row action suppression while editing, whitespace-only save
 * gating, cancel unlock without mutation, save persistence across refresh, and
 * exact single Rust execution after the held turn releases.
 */
export async function verifyNextQueueEdit(options: VerifyNextQueueEditOptions): Promise<void> {
  const { page, startHoldTurn, readQueueMarkers, readAcpEvents, countMessagesContaining } = options
  const sel: QueueEditSelectors = {
    ...DEFAULT_QUEUE_EDIT_SELECTORS,
    ...options.selectors
  }

  // An idle composer has no mode switch. Start the turn before choosing queue mode.
  const hold = await startHoldTurn('edit-hold')
  await page.getByTestId('next-mode-queue').click()
  await expect(page.getByTestId('next-mode-queue')).toHaveAttribute('aria-pressed', 'true', {
    timeout: 15000
  })

  const originalMarker = 's3-edit-orig-' + randomUUID()
  const cancelledMarker = 's3-edit-cancel-' + randomUUID()
  const editedMarker = 's3-edit-saved-' + randomUUID()
  const originalPrompt = `[MARK:${originalMarker}]`
  const cancelledPrompt = `[MARK:${cancelledMarker}]`
  const editedPrompt = `[MARK:${editedMarker}]`

  await page.getByTestId('next-input').fill(originalPrompt)
  await page.getByTestId('next-send').click()
  await expect(page.getByTestId('next-input')).toHaveValue('', { timeout: 15000 })

  const panel = page.getByTestId('next-queue-panel')
  if (!(await panel.isVisible())) {
    await page.getByTestId('next-queue-toggle').click()
    await expect(panel).toBeVisible({ timeout: 15000 })
  }
  await page.getByTestId('next-queue-refresh').click()
  await expect
    .poll(async () => (await readQueueMarkers()).map((row) => row.marker), { timeout: 15000 })
    .toEqual([originalMarker])

  const initialRows = await readQueueMarkers()
  expect(initialRows).toHaveLength(1)
  const itemId = initialRows[0]!.id
  expect(itemId.length).toBeGreaterThan(0)

  const itemRow = () =>
    page.locator(`[data-testid="next-queue-item"][data-queue-item-id=${JSON.stringify(itemId)}]`)

  const assertEditingHeld = async (row: Locator) => {
    const container = sel.editorContainer(row)
    await expect(container).toBeVisible({ timeout: 15000 })
    await expect(container).toHaveAttribute('data-queue-item-id', itemId)
    await expect(container).toHaveAttribute('data-lock-state', 'held')
    await expect(sel.discardButton(row)).toHaveCount(0)
    await expect(sel.editButton(row)).toHaveCount(0)
    await expect(row.getByTestId('next-queue-send-now')).toHaveCount(0)
    await expect(row.getByTestId('next-queue-withdraw')).toHaveCount(0)
  }

  // 1. editStart -> modify -> editCancel must unlock without persisting changes.
  const rowForCancel = itemRow()
  await expect(sel.editButton(rowForCancel)).toBeEnabled({ timeout: 15000 })
  await sel.editButton(rowForCancel).click()

  await assertEditingHeld(rowForCancel)
  const cancelEditor = sel.editor(rowForCancel)
  await expect(cancelEditor).toHaveValue(originalPrompt, { timeout: 15000 })
  await cancelEditor.fill(cancelledPrompt)
  await expect(sel.cancelButton(rowForCancel)).toBeEnabled({ timeout: 15000 })
  await sel.cancelButton(rowForCancel).click()

  await expect(sel.editorContainer(rowForCancel)).toHaveCount(0, { timeout: 15000 })
  await expect(sel.editButton(rowForCancel)).toBeEnabled({ timeout: 15000 })
  await page.getByTestId('next-queue-refresh').click()
  await expect
    .poll(readQueueMarkers, { timeout: 15000 })
    .toEqual([{ id: itemId, marker: originalMarker }])
  await expect(itemRow().locator('.nx-queue-item-text')).toHaveText(originalPrompt)

  // 2. editStart -> reject whitespace-only -> replace text -> editSave persists across refresh.
  const rowForSave = itemRow()
  await expect(sel.editButton(rowForSave)).toBeEnabled({ timeout: 15000 })
  await sel.editButton(rowForSave).click()

  await assertEditingHeld(rowForSave)
  const saveEditor = sel.editor(rowForSave)
  await expect(saveEditor).toHaveValue(originalPrompt, { timeout: 15000 })

  await saveEditor.fill('   ')
  await expect(sel.saveButton(rowForSave)).toBeDisabled()
  await expect(sel.validationNotice(rowForSave)).toBeVisible()

  await saveEditor.fill(editedPrompt)
  await expect(sel.validationNotice(rowForSave)).toHaveCount(0)
  await expect(sel.saveButton(rowForSave)).toBeEnabled({ timeout: 15000 })
  await sel.saveButton(rowForSave).click()

  await expect(sel.editorContainer(rowForSave)).toHaveCount(0, { timeout: 15000 })
  await expect(itemRow().locator('.nx-queue-item-text')).toHaveText(editedPrompt)
  await expect
    .poll(readQueueMarkers, { timeout: 15000 })
    .toEqual([{ id: itemId, marker: editedMarker }])
  await page.getByTestId('next-queue-refresh').click()
  await expect
    .poll(readQueueMarkers, { timeout: 15000 })
    .toEqual([{ id: itemId, marker: editedMarker }])
  await expect(itemRow().locator('.nx-queue-item-text')).toHaveText(editedPrompt)
  await expect(itemRow()).not.toContainText(originalMarker)

  // Nothing queued may have started while the holding turn is still active.
  const preReleaseEvents = await readAcpEvents()
  for (const marker of [originalMarker, cancelledMarker, editedMarker]) {
    expect(
      preReleaseEvents.filter((row) => row.event === 'prompt-start' && row.marker === marker)
    ).toHaveLength(0)
  }

  // 3. Release the held turn and verify Rust executes the edited draft exactly once.
  const releaseToken = 's3-edit-rel-' + randomUUID()
  await writeFile(join(hold.barrier, 'release'), releaseToken)
  await expect(
    page.getByTestId('next-history').getByText(`Hold released: ${releaseToken}`, { exact: false })
  ).toBeVisible({ timeout: 25000 })

  await expect(
    page
      .locator('[data-testid="next-message"][data-role="assistant"]')
      .filter({ hasText: `Echo: ${editedPrompt}` })
  ).toHaveCount(1, { timeout: 25000 })
  await expect(
    page.locator('[data-testid="next-message"][data-role="user"]').filter({ hasText: editedPrompt })
  ).toHaveCount(1, { timeout: 15000 })

  await expect
    .poll(
      async () => {
        const events = await readAcpEvents()
        const starts = events.filter(
          (row) => row.event === 'prompt-start' && row.marker === editedMarker
        )
        const ends = events.filter(
          (row) => row.event === 'prompt-end' && row.marker === editedMarker
        )
        return starts.length === 1 && ends.length === 1 && ends[0]?.stop_reason === 'end_turn'
      },
      { timeout: 25000 }
    )
    .toBe(true)

  const finalEvents = await readAcpEvents()
  for (const forbidden of [originalMarker, cancelledMarker]) {
    expect(
      finalEvents.filter((row) => row.event === 'prompt-start' && row.marker === forbidden)
    ).toHaveLength(0)
    expect(await countMessagesContaining(forbidden)).toBe(0)
  }

  await expect(page.getByTestId('next-stop')).toHaveCount(0, { timeout: 15000 })
  await page.getByTestId('next-queue-refresh').click()
  await expect(page.getByTestId('next-queue-item')).toHaveCount(0, { timeout: 15000 })

  // This fixture is a custom ACP agent. The real replacement route only
  // supports agents that can fork a prior turn, so preflight must fail closed.
  await page.getByTestId('next-queue-toggle').click()
  await page.getByTestId('next-edit-message').click()
  await expect(page.getByTestId('next-edit-error')).toContainText(/Codex.*Claude/)
  await expect(page.getByTestId('next-edit-submit')).toHaveCount(0)
  await page.getByTestId('next-edit-cancel').click()
  await expect(page.getByTestId('next-edit-form')).toHaveCount(0)
  await expect(
    page.locator('[data-testid="next-message"][data-role="user"]').filter({ hasText: editedPrompt })
  ).toHaveCount(1)
}
