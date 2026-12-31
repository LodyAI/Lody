import { expect, type Page } from '../../../e2e/node_modules/@playwright/test'

const wait = { timeout: 15000 }
type Tool = 'goals' | 'interactions' | 'schedule' | 'terminal'

/** The tools fixture has one local project, a real scripted ACP and an idle conversation. */
export async function verifyNextServices(first: Page, second: Page) {
  const composer = first.getByTestId('next-input')
  const original = await composer.inputValue()
  const open = async (tool: Tool, page = first) => {
    const dialog = page.getByTestId('next-workspace-tool')
    await page.getByTestId('next-tool-more').click()
    await page.getByTestId(`next-tool-${tool}`).click()
    await expect(dialog).toHaveAttribute('data-tool', tool, wait)
    const panel = dialog.getByTestId(`next-${tool}-panel`)
    await expect(panel).toBeVisible(wait)
    await expect.poll(() => panel.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    return panel
  }
  const close = async (tool: Tool, page = first) => {
    const more = page.getByTestId('next-tool-more')
    const dialog = page.getByTestId('next-workspace-tool')
    await dialog.getByTestId(`next-${tool}-close`).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => more.evaluate((el) => document.activeElement === el)).toBe(true)
  }

  const goals = await open('goals')
  const objective = goals.getByTestId('next-goal-input')
  await expect(goals.getByTestId('next-goal-set')).toBeEnabled(wait)
  await objective.fill('Unsaved goal draft')
  await goals.getByTestId('next-goals-refresh').click()
  await expect(goals.getByTestId('next-goal-set')).toBeEnabled(wait)
  await expect(objective).toHaveValue('Unsaved goal draft')
  await close('goals')

  const approvals = await open('interactions')
  await expect(approvals.getByTestId('next-interactions-empty')).toBeVisible(wait)
  await expect(approvals.getByTestId('next-interaction-submit')).toHaveCount(0)
  await close('interactions')

  const schedules = await open('schedule')
  const title = 'Next manual schedule'
  const prompt = 'Summarize this synthetic project'
  await schedules.getByTestId('next-schedule-new').click()
  await schedules.getByTestId('next-schedule-title').fill(title)
  await schedules.getByTestId('next-schedule-agent').selectOption('cfg-next-scripted-acp')
  await expect(schedules.getByTestId('next-schedule-trigger')).toHaveValue('manual')
  await schedules.getByTestId('next-schedule-prompt').fill(prompt)
  await schedules.getByTestId('next-schedule-save').click()
  const initialRow = schedules.getByTestId('next-schedule-row').filter({ hasText: title })
  await expect(initialRow).toBeVisible(wait)
  await initialRow.getByTestId('next-schedule-details').click()
  const firstTitle = schedules.getByTestId('next-schedule-title')
  await expect(firstTitle).toHaveValue(title, wait)
  await expect(schedules.getByTestId('next-schedule-prompt')).toHaveValue(prompt)
  await expect(schedules.getByTestId('next-schedule-save')).toBeDisabled()

  // Stage two edits against one actual version before either window writes.
  const other = await open('schedule', second)
  const secondRow = other.getByTestId('next-schedule-row')
  await secondRow.filter({ hasText: title }).getByTestId('next-schedule-details').click()
  const secondPrompt = other.getByTestId('next-schedule-prompt')
  const secondTitle = other.getByTestId('next-schedule-title')
  const secondSave = other.getByTestId('next-schedule-save')
  const revisedTitle = 'Edited manual schedule'
  const revisedPrompt = 'List the synthetic project changes'
  await expect(secondPrompt).toHaveValue(prompt, wait)
  await secondPrompt.fill(revisedPrompt)
  await firstTitle.fill(revisedTitle)
  await schedules.getByTestId('next-schedule-save').click()
  const row = schedules.getByTestId('next-schedule-row').filter({ hasText: revisedTitle })
  await expect(row).toBeVisible(wait)

  await secondSave.click()
  const review = other.getByTestId('next-schedule-review')
  await expect(review).toHaveAttribute('data-state', 'stale', wait)
  await expect(secondPrompt).toHaveValue(revisedPrompt)
  await expect(secondTitle).toHaveValue(title)
  await expect(secondSave).toBeDisabled()
  await review.getByTestId('next-schedule-check').click()
  await expect(review.getByTestId('next-schedule-current-title')).toHaveText(revisedTitle, wait)
  await expect(review.getByTestId('next-schedule-current-prompt')).toHaveText(prompt)
  await review.getByTestId('next-schedule-reapply').click()
  await expect(secondTitle).toHaveValue(revisedTitle)
  await expect(secondPrompt).toHaveValue(revisedPrompt)
  await secondSave.click()
  await expect(secondRow.filter({ hasText: revisedTitle })).toBeVisible(wait)
  await close('schedule', second)
  await close('schedule')

  const reopened = await open('schedule')
  await row.getByTestId('next-schedule-details').click()
  await expect(firstTitle).toHaveValue(revisedTitle, wait)
  await expect(reopened.getByTestId('next-schedule-prompt')).toHaveValue(revisedPrompt)
  await expect(reopened.getByTestId('next-schedule-agent-id')).toHaveText('cfg-next-scripted-acp')
  await expect(reopened.getByTestId('next-schedule-trigger')).toHaveValue('manual')
  await expect(reopened.getByTestId('next-schedule-save')).toBeDisabled()
  await first.keyboard.press('Escape')
  await row.getByTestId('next-schedule-delete').click()
  await row.getByTestId('next-schedule-confirm-delete').click()
  await expect(row).toHaveCount(0, wait)
  await expect(schedules.getByTestId('next-schedule-empty')).toBeVisible(wait)
  await close('schedule')
  await open('schedule', second)
  await expect(other.getByTestId('next-schedule-empty')).toBeVisible(wait)
  await close('schedule', second)

  const terminals = await open('terminal')
  await terminals.getByTestId('next-terminal-open').click()
  const canvas = terminals.getByTestId('next-terminal-canvas')
  await expect(canvas).toHaveAttribute('data-ready', 'true', wait)
  await terminals.getByTestId('next-terminal-detach').click()
  await terminals.getByTestId('next-terminal-item').click()
  await expect(canvas).toHaveAttribute('data-ready', 'true', wait)
  await canvas.locator('textarea').focus()

  // Live preference updates from another window (real cross-window `storage` events)
  // must keep the same xterm DOM node, preserve scrollback and typed input, and allow
  // continuing on the active PTY.
  const origPrefs = await second.evaluate(() => ({
    lang: window.localStorage.getItem('lody-language'),
    font: window.localStorage.getItem('lody-terminal-font-size')
  }))
  const origFontAttr = await canvas.getAttribute('data-font-size')
  const origDocLang = await first.evaluate(() => document.documentElement.lang)
  const nextLang = origDocLang.toLowerCase().startsWith('zh') ? 'en' : 'zh'
  const nextFont = origFontAttr === '18' ? 14 : 18
  const rows = canvas.locator('.xterm-rows')
  let failed = false
  try {
    await first.evaluate(() => {
      const el = document.querySelector('[data-testid="next-terminal-canvas"] .xterm')
      if (!el) throw new Error('missing .xterm element')
      Reflect.set(window, '__liveXtermRef', el)
    })
    await first.keyboard.type("printf 'BUF_%s\\n' KEEP")
    await first.keyboard.press('Enter')
    await expect(rows).toContainText('BUF_KEEP', wait)
    await first.keyboard.type("printf 'LIVE_%s\\n' ")
    await expect(rows).toContainText("printf 'LIVE_%s\\n'", wait)

    await second.evaluate(
      (prefs) => {
        window.localStorage.setItem('lody-language', JSON.stringify(prefs.lang))
        window.localStorage.setItem('lody-terminal-font-size', JSON.stringify(prefs.font))
      },
      { lang: nextLang, font: nextFont }
    )
    await expect(canvas).toHaveAttribute('data-font-size', String(nextFont), wait)
    await expect
      .poll(() => first.evaluate(() => document.documentElement.lang), wait)
      .toBe(nextLang)
    await expect(canvas).toHaveAttribute('data-ready', 'true')
    expect(
      await first.evaluate(() => {
        const current = document.querySelector('[data-testid="next-terminal-canvas"] .xterm')
        return current !== null && current === Reflect.get(window, '__liveXtermRef')
      })
    ).toBe(true)
    await expect(rows).toContainText('BUF_KEEP')
    await expect(rows).toContainText("printf 'LIVE_%s\\n'")

    await first.keyboard.type('OK')
    await first.keyboard.press('Enter')
    await expect(rows).toContainText('LIVE_OK', wait)
    expect(
      await first.evaluate(() => {
        const current = document.querySelector('[data-testid="next-terminal-canvas"] .xterm')
        return current !== null && current === Reflect.get(window, '__liveXtermRef')
      })
    ).toBe(true)
  } catch (error) {
    failed = true
    throw error
  } finally {
    await second
      .evaluate((prefs) => {
        if (prefs.lang === null) window.localStorage.removeItem('lody-language')
        else window.localStorage.setItem('lody-language', prefs.lang)
        if (prefs.font === null) window.localStorage.removeItem('lody-terminal-font-size')
        else window.localStorage.setItem('lody-terminal-font-size', prefs.font)
      }, origPrefs)
      .catch(() => {})
    await first
      .evaluate(() => {
        Reflect.deleteProperty(window, '__liveXtermRef')
      })
      .catch(() => {})
    if (!failed && origFontAttr !== null) {
      await expect(canvas).toHaveAttribute('data-font-size', origFontAttr, wait)
      await expect
        .poll(() => first.evaluate(() => document.documentElement.lang), wait)
        .toBe(origDocLang)
    }
  }

  await first.keyboard.type('exit 17')
  await first.keyboard.press('Enter')
  await expect(terminals.getByTestId('next-terminal-exit')).toHaveAttribute('data-code', '17', wait)
  await close('terminal')
  await expect(composer).toHaveValue(original)
}
