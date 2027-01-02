import { composerText, expectComposerText } from './composer-text';
import { expect, test, type Page } from '@playwright/test';

const story = (name = 'inline') => `/iframe.html?id=chat-messagequotes--${name}&viewMode=story`;
const input = (page: Page) => page.getByRole('combobox', { name: 'Message', exact: true });

async function openQuoteStory(page: Page, name = 'inline', globals = '') {
  await page.goto(story(name) + globals);
  // Wait for the real editor: the dev server may still be compiling the story.
  await expect(input(page)).toBeVisible({ timeout: 30_000 });
}

/** The composer's draft as copied: quotes in full, as they would be sent. */
async function copiedDraft(page: Page) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await input(page).press('ControlOrMeta+a');
  await input(page).press('ControlOrMeta+c');
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  return copied.replace(/^> ?/gm, '');
}

async function selectPassage(page: Page, index: number) {
  const paragraph = page.locator(`[data-conversation-turn-id="quote-source-${index}"] p`).first();
  await paragraph.scrollIntoViewIfNeeded();
  const box = (await paragraph.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 8);
  await page.mouse.down();
  await page.mouse.move(box.x + Math.min(box.width - 3, 260), box.y + 8, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByRole('button', { name: 'Quote', exact: true })).toBeVisible();
  return page.evaluate(() => getSelection()!.toString());
}

test('a modal covers the quote action when the background selection is restored', async ({
  page,
}) => {
  await openQuoteStory(page, 'modal-over-selection');
  await selectPassage(page, 11);
  const range = await page.evaluateHandle(() => getSelection()!.getRangeAt(0).cloneRange());
  await page.getByRole('button', { name: 'Open settings' }).click();
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  const quote = page.getByText('Quote', { exact: true });
  await page.evaluate(() => getSelection()!.removeAllRanges());
  await expect(quote).toHaveCount(0);
  await page.evaluate((retained) => getSelection()!.addRange(retained), range);
  await expect(quote).toBeVisible();

  const bounds = (await quote.boundingBox())!;
  const panel = (await dialog.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(panel.x);
  expect(bounds.y).toBeGreaterThanOrEqual(panel.y);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(panel.x + panel.width);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(panel.y + panel.height);
  const shot = () => page.screenshot({ clip: bounds, animations: 'disabled' });
  const retained = await shot();
  await page.evaluate(() => getSelection()!.removeAllRanges());
  await expect(quote).toHaveCount(0);
  expect((await shot()).equals(retained)).toBe(true);
});

test('native selection action does not resize or scroll the conversation, and quotes keep question order', async ({
  page,
}, testInfo) => {
  await openQuoteStory(page);
  await expect(input(page)).toBeVisible();
  const viewport = page.locator('.chat-scrollbar');
  const before = await viewport.evaluate((node) => ({
    height: node.getBoundingClientRect().height,
    top: node.scrollTop,
  }));
  const first = await selectPassage(page, 11);
  expect(first.trim()).not.toBe('');
  const selectionBounds = await page.evaluate(() => {
    const rect = getSelection()!.getRangeAt(0).getClientRects()[0]!;
    return { top: rect.top, center: (rect.left + rect.right) / 2 };
  });
  const actionBounds = (await page
    .getByRole('button', { name: 'Quote', exact: true })
    .boundingBox())!;
  expect(actionBounds.y + actionBounds.height).toBeLessThan(selectionBounds.top);
  expect(actionBounds.x + actionBounds.width / 2).toBeCloseTo(selectionBounds.center, 0);
  await page.screenshot({ path: testInfo.outputPath('quote-action-above.png') });
  expect(
    await viewport.evaluate((node) => ({
      height: node.getBoundingClientRect().height,
      top: node.scrollTop,
    }))
  ).toEqual(before);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await expect(input(page)).toBeFocused();
  await page.keyboard.insertText(' Question A? ');
  const second = await selectPassage(page, 10);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await page.keyboard.insertText(' Question B? ');
  const value = await composerText(input(page));
  expect(value.match(/\[Passage /g)).toHaveLength(2);
  expect(value.indexOf('Question A?')).toBeLessThan(value.lastIndexOf('[Passage '));
  expect(value.lastIndexOf('[Passage ')).toBeLessThan(value.indexOf('Question B?'));
  const quoteStyles = await input(page)
    .locator('[data-mention-value]')
    .evaluateAll((chips) =>
      chips.map((chip) => {
        const style = getComputedStyle(chip);
        return {
          background: style.backgroundColor,
          colourMatchesLink:
            style.color ===
            getComputedStyle(chip.ownerDocument.querySelector('.markdown-renderer a')!).color,
          marginInline: Number.parseFloat(style.marginInlineStart),
          marginBlock: Number.parseFloat(style.marginBlockStart),
        };
      })
    );
  expect(quoteStyles).toHaveLength(2);
  for (const quote of quoteStyles) {
    expect(quote.background).toBe('rgba(0, 0, 0, 0)');
    expect(quote.colourMatchesLink).toBe(true);
    expect(quote.marginInline).toBe(1);
    expect(quote.marginBlock).toBe(0);
  }
  await page.screenshot({ path: testInfo.outputPath('inline-quotes.png') });
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expectComposerText(input(page), '');
  const bubble = page.locator('[data-user-message-bubble]').last();
  await expect(bubble).toContainText('Question A?');
  await expect(bubble).toContainText('Question B?');
  const chips = bubble.getByRole('button').filter({ hasText: 'Passage ' });
  await expect(chips).toHaveCount(2);
  await chips.first().click();
  await expect(
    page.locator('[data-conversation-turn-id="quote-source-11"] [data-quote-source-highlight]')
  ).toHaveCount(1);
  await expect(bubble).not.toContainText('Collapse quote');
  await expect(bubble).not.toContainText(first.trim());
  await chips.last().click();
  await expect(
    page.locator('[data-conversation-turn-id="quote-source-10"] [data-quote-source-highlight]')
  ).toHaveCount(1);
});

test('quotes insert at the saved caret and grow the composer before typing resumes', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openQuoteStory(page);
  await input(page).fill('Before the quote\nAfter the quote with trailing text');
  await input(page).press('Home');
  const before = (await input(page).boundingBox())!.height;
  await selectPassage(page, 11);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(input(page)).toBeFocused();
  await expect.poll(async () => (await input(page).boundingBox())!.height).toBeGreaterThan(before);
  await page.screenshot({ path: testInfo.outputPath('quote-caret-and-growth.png') });
  await page.keyboard.insertText('QUESTION');
  const value = await composerText(input(page));
  expect(value).toMatch(/^Before the quote\n.*\[Passage /s);
  expect(value).toContain('QUESTIONAfter the quote with trailing text');
});

test('a capped composer reveals the insertion caret in a long draft', async ({
  page,
}, testInfo) => {
  await openQuoteStory(page, 'scrollable-draft');
  await input(page).click();
  // End/Meta+End scroll instead of moving the caret on some hosts.
  for (let line = 0; line < 20; line += 1) await input(page).press('ArrowDown');
  await selectPassage(page, 11);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await expect(input(page)).toBeFocused();
  expect(await composerText(input(page))).toMatch(/^(Existing draft line\n){18}.*\[Passage /s);
  // A collapsed native range immediately after a decorator has no client rect.
  // Its preceding quote's end is the visible insertion point; measure that DOM.
  const chip = input(page).locator('[data-mention-value]').last();
  await expect
    .poll(async () => {
      const [caret, bounds] = [(await chip.boundingBox())!, (await input(page).boundingBox())!];
      return caret.y >= bounds.y && caret.y + caret.height <= bounds.y + bounds.height + 1;
    })
    .toBe(true);
  await page.screenshot({ path: testInfo.outputPath('quote-scrollable-draft.png') });
  await page.keyboard.insertText('VISIBLE_CARET');
  expect(await composerText(input(page))).toMatch(/\[Passage .*VISIBLE_CARET$/s);
});

for (const theme of ['light', 'dark']) {
  test(`adjacent quotes retain spacing without overflow in ${theme} mode`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await openQuoteStory(page, 'multiple-quotes', `&globals=theme:${theme}`);
    await expect(page.locator('html')).toHaveClass(new RegExp(theme));
    const chips = input(page).locator('[data-mention-value]');
    await expect(chips).toHaveCount(3);
    const linkColour = await page
      .locator('.markdown-renderer a')
      .first()
      .evaluate((link) => getComputedStyle(link).color);
    const quoteColours = await chips.evaluateAll((nodes) =>
      nodes.map((node) => getComputedStyle(node).color)
    );
    expect(quoteColours).toEqual([linkColour, linkColour, linkColour]);
    await expect
      .poll(async () =>
        input(page).evaluate((element) => element.scrollWidth <= element.clientWidth)
      )
      .toBe(true);
    const [first, second] = await chips.evaluateAll((nodes) => [
      Array.from(nodes[0]!.getClientRects()).at(-1)!.toJSON(),
      nodes[1]!.getClientRects()[0]!.toJSON(),
    ]);
    if (Math.abs(second.top - first.top) < 1) {
      expect(second.left - first.right).toBeGreaterThanOrEqual(2);
    } else {
      expect(second.top).toBeGreaterThanOrEqual(first.bottom);
    }
    await page.screenshot({ path: testInfo.outputPath(`multiple-quotes-${theme}.png`) });
    await input(page).focus();
    await input(page).press('ControlOrMeta+a');
    await expect(input(page).locator('[data-mention-value][data-selected]')).toHaveCount(3);
    const selectionColours = await chips.evaluateAll((nodes) =>
      nodes.map((node) => ({
        actual: getComputedStyle(node).backgroundColor,
        text: getComputedStyle(node.closest('p')!, '::selection').backgroundColor,
        shadow: getComputedStyle(node).boxShadow,
      }))
    );
    for (const colour of selectionColours) {
      expect(colour.actual).toBe(colour.text);
      expect(colour.shadow).toBe('none');
    }
    await page.screenshot({ path: testInfo.outputPath(`multiple-quotes-selected-${theme}.png`) });
  });
}

for (const navigation of ['ArrowLeft', 'Home', 'pointer'] as const) {
  test(`a line-start quote accepts typing on its left via ${navigation}`, async ({
    page,
  }, testInfo) => {
    await openQuoteStory(page, 'line-start-quote');
    const composer = input(page);
    await composer.focus();
    await composer.press('ControlOrMeta+a');
    await composer.press('ArrowRight');
    if (navigation === 'pointer') {
      const chip = (await composer.locator('[data-mention-value]').boundingBox())!;
      await page.mouse.click(chip.x - 2, chip.y + chip.height / 2);
    } else {
      // Step over the space that separates the quote from what follows.
      if (navigation === 'ArrowLeft') await composer.press('ArrowLeft');
      await composer.press(navigation);
    }
    const caretBoxHeight = await composer.evaluate(() => {
      const range = getSelection()?.getRangeAt(0);
      const element =
        range?.startContainer instanceof Element
          ? range.startContainer
          : range?.startContainer.parentElement;
      const style = getComputedStyle(element!);
      return {
        display: style.display,
        height: element!.getBoundingClientRect().height,
        fontSize: Number.parseFloat(style.fontSize),
        beforeContent: getComputedStyle(element!, '::before').content,
        afterContent: getComputedStyle(element!, '::after').content,
      };
    });
    expect(caretBoxHeight.display).toBe('inline');
    expect(caretBoxHeight.height).toBeGreaterThanOrEqual(caretBoxHeight.fontSize);
    expect(caretBoxHeight.beforeContent).toBe('none');
    expect(caretBoxHeight.afterContent).toBe('none');
    await page.keyboard.insertText('before');
    expect(await composerText(composer)).toMatch(/^Previous line\nbefore.*\[A quote /s);
    await expect(composer.locator('[data-mention-value]')).toHaveCount(1);
    await composer.press('ControlOrMeta+z');
    expect(await composerText(composer)).toMatch(/^Previous line\n.*\[A quote /s);
    await page.screenshot({ path: testInfo.outputPath(`left-edge-${navigation}.png`) });
  });
}

test('IME input at a line-start quote stays before the snapshot', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', 'IME uses the Chromium DevTools protocol');
  await openQuoteStory(page, 'line-start-quote');
  const composer = input(page);
  await composer.focus();
  await composer.press('ControlOrMeta+a');
  await composer.press('ArrowRight');
  await composer.press('ArrowLeft');
  await composer.press('ArrowLeft');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  await expect(composer.locator('[data-mention-value]')).toHaveCount(1);
  await cdp.send('Input.insertText', { text: '中' });
  await expect.poll(() => composerText(composer)).toMatch(/^Previous line\n中.*\[A quote /s);
});

test('quote selection has no invisible tail and replaces the whole snapshot with undo', async ({
  page,
  context,
  browserName,
}, testInfo) => {
  await openQuoteStory(page, 'quote-selection');
  const composer = input(page);
  const chip = composer.locator('[data-mention-value]');
  await expect(chip).toHaveCount(1);
  const raw = await composerText(composer);
  const geometry = await chip.evaluate((node) => {
    const label = node.querySelector('[data-mention-label]')!;
    const paddingRight = Number.parseFloat(getComputedStyle(node).paddingRight);
    return {
      text: node.textContent,
      paddingRight,
      trailingWidth:
        node.getBoundingClientRect().right - label.getBoundingClientRect().right - paddingRight,
    };
  });
  expect(geometry.text).toBe('Selecting text and scrolling');
  expect(geometry.paddingRight).toBe(6);
  expect(geometry.trailingWidth).toBeLessThan(0.5);
  await composer.click();
  await composer.press('ControlOrMeta+a');
  await composer.press('ArrowRight');
  await composer.press('Shift+ArrowLeft');
  await expect(chip).toHaveAttribute('data-selected', '');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const selection = await chip.evaluate((node) => ({
    background: getComputedStyle(node).backgroundColor,
    nativeBackground: getComputedStyle(node, '::selection').backgroundColor,
    color: getComputedStyle(node).color,
    labelColor: getComputedStyle(node.querySelector('[data-mention-label]')!).color,
    textSelectionBackground: getComputedStyle(node.closest('p')!, '::selection').backgroundColor,
    textSelectionColor: getComputedStyle(node.closest('p')!, '::selection').color,
    shadow: getComputedStyle(node).boxShadow,
    radius: getComputedStyle(node).borderRadius,
  }));
  expect(selection.background).toBe(selection.textSelectionBackground);
  expect(selection.color).toBe(selection.textSelectionColor);
  expect(selection.shadow).toBe('none');
  expect(selection.radius).toBe('0px');
  expect(selection.nativeBackground).toBe('rgba(0, 0, 0, 0)');
  expect(selection.color).toBe(selection.labelColor);
  await page.screenshot({ path: testInfo.outputPath('quote-selected.png') });
  if (browserName === 'chromium') {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await composer.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      '> Selecting text and scrolling'
    );
  }
  await page.keyboard.insertText('Replacement');
  await expectComposerText(composer, 'Before Replacement');
  await expect(chip).toHaveCount(0);
  await composer.press('ControlOrMeta+z');
  await expectComposerText(composer, raw);
  await expect(chip).toHaveCount(1);
  await composer.press('ControlOrMeta+a');
  await chip.click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByLabel('Original quote', { exact: true })).toHaveValue(
    'Selecting text and scrolling'
  );
});

test('dragging back across a quote keeps the range instead of opening its preview', async ({
  page,
}, testInfo) => {
  await openQuoteStory(page, 'quote-selection');
  const composer = input(page);
  await composer.click();
  await composer.press('ControlOrMeta+a');
  await composer.press('ArrowRight');
  await page.keyboard.insertText(' after');
  const chip = composer.locator('[data-mention-value]');
  const box = (await chip.boundingBox())!;
  const tail = await composer.locator('p').evaluate((p) => {
    const range = document.createRange();
    range.selectNodeContents(p.lastChild!);
    return range.getBoundingClientRect().toJSON();
  });
  await page.mouse.move(tail.right - 1, tail.top + tail.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(chip).toHaveAttribute('data-selected', '');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('quote-drag-selection.png') });
  await page.keyboard.press('Backspace');
  await expect(chip).toHaveCount(0);
  expect(await composerText(composer)).toContain('Before ');
  await composer.press('ControlOrMeta+z');
  await expect(chip).toHaveCount(1);
  await page.mouse.click(tail.right - 1, tail.top + tail.height / 2);
  await page.keyboard.down('Shift');
  await page.mouse.click(box.x + 1, box.y + box.height / 2);
  await page.keyboard.up('Shift');
  await expect(chip).toHaveAttribute('data-selected', '');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the quote action flips below a selection at the viewport top edge', async ({ page }) => {
  await openQuoteStory(page);
  const paragraph = page.locator('[data-conversation-turn-id="quote-source-8"] p').first();
  await expect(paragraph).toBeAttached();
  const viewport = page.locator('.chat-scrollbar');
  await viewport.dispatchEvent('wheel', { deltaY: -1 });
  await viewport.evaluate((element) => {
    const source = element.querySelector('[data-conversation-turn-id="quote-source-8"] p')!;
    element.scrollTop +=
      source.getBoundingClientRect().top - element.getBoundingClientRect().top - 2;
  });
  await expect.poll(async () => (await paragraph.boundingBox())!.y).toBeLessThan(10);
  await paragraph.evaluate((element) => {
    const node = element.firstChild!;
    getSelection()!.setBaseAndExtent(node, 0, node, Math.min(30, node.textContent!.length));
  });
  await expect(page.getByRole('button', { name: 'Quote', exact: true })).toBeVisible();
  const selectionBottom = await page.evaluate(
    () => getSelection()!.getRangeAt(0).getBoundingClientRect().bottom
  );
  const action = (await page.getByRole('button', { name: 'Quote', exact: true }).boundingBox())!;
  expect(action.y).toBeGreaterThan(selectionBottom);
});

test('a quote jumps to its passage, and undo/redo treats it as one unit', async ({ page }) => {
  await openQuoteStory(page);
  await selectPassage(page, 11);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  const quoted = await composerText(input(page));
  expect(quoted).toMatch(/\]\u2007 $/);
  // The caret sits after the separating space; step back to the quote itself.
  await input(page).press('End');
  await input(page).press('ArrowLeft');
  await input(page).press('Backspace');
  await expectComposerText(input(page), 'Explain this passage: ');
  await input(page).press('ControlOrMeta+z');
  await expectComposerText(input(page), quoted);
  await input(page).press('ControlOrMeta+Shift+z');
  await expect.poll(() => composerText(input(page))).not.toBe(quoted);
  await input(page).press('ControlOrMeta+z');
  // A click inside the painted quote follows it, through the editor's chip hit testing.
  const chip = page
    .locator('[data-composer-editor] [data-mention-value]')
    .filter({ hasText: 'Passage ' })
    .first();
  const box = (await chip.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(
    page.locator('[data-conversation-turn-id="quote-source-11"] [data-quote-source-highlight]')
  ).toHaveCount(1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectComposerText(input(page), quoted);
});

test('rejected sends preserve the narrow-screen quote draft', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openQuoteStory(page, 'rejected');
  await selectPassage(page, 11);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  const draft = await composerText(input(page));
  const quoted = await highlighted(page);
  expect(quoted).not.toBe('');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expectComposerText(input(page), draft);
  expect(await highlighted(page)).toBe(quoted);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a sent quote stays inside a narrow chat column in a wide window', async ({ page }) => {
  // Desktop split panes narrow the chat column while the window stays wide, so
  // window-width breakpoints must not lift the bubble's column bound.
  await page.setViewportSize({ width: 1280, height: 780 });
  await openQuoteStory(page);
  await selectPassage(page, 11);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await expect.poll(() => composerText(input(page))).toContain('[Passage ');
  await page.locator('#storybook-root').getByRole('button', { name: 'Send', exact: true }).click();
  const bubble = page.locator('[data-user-message-bubble]').last();
  await expect(bubble.getByRole('button').filter({ hasText: 'Passage ' })).toBeVisible();
  await page.evaluate(() => {
    document.body.style.width = '340px';
  });
  const metadata = page.getByTestId('user-message-metadata').last();
  await expect
    .poll(async () => {
      const [bubbleBox, stackBox] = [
        (await bubble.boundingBox())!,
        (await metadata.boundingBox())!,
      ];
      return bubbleBox.x + bubbleBox.width - (stackBox.x + stackBox.width);
    })
    .toBeLessThanOrEqual(0.5);
});

// Short, mention-only, mixed chips, collapsed, long path, long English, long CJK,
// an unbreakable URL, mixed CJK/English/chips/URL, and Markdown — see `Chat/MessageTextChips`.
const SENT_ROW_COUNT = 10;
for (const wide of [false, true]) {
  for (const [width, height] of [
    [360, 780],
    [600, 780],
    [900, 780],
    [1280, 780],
    [1920, 1000],
  ] as const) {
    test(`sent bubbles hug the avatar without touching it at ${width}px${wide ? ' in wide mode' : ''}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript(
        (value) => localStorage.setItem('lody-conversation-wide-mode', value),
        String(wide)
      );
      await page.goto('/iframe.html?id=chat-messagetextchips--sent-rows&viewMode=story');
      await expect(page.locator('[data-user-message-bubble]').first()).toBeVisible({
        timeout: 15_000,
      });
      const viewport = page.locator('.chat-scrollbar');
      const scrollTop = () => viewport.evaluate((node) => node.scrollTop);
      const box = (await viewport.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      // The list is virtualized and opens at the latest row: measure the mounted
      // rows, then wheel up half a screen, until every row has been seen.
      const measured = new Set<string>();
      for (let step = 0; step < 40 && measured.size < SENT_ROW_COUNT; step += 1) {
        const rows = await page.evaluate(() =>
          [...document.querySelectorAll<HTMLElement>('[data-conversation-turn-id^="layout-user-"]')]
            .map((row) => {
              const bubble = row.querySelector('[data-user-message-bubble]');
              const stack = row.querySelector(
                '[data-testid="user-message-metadata"]'
              )?.parentElement;
              const avatar = stack?.previousElementSibling;
              if (!bubble || !stack || !avatar) return null;
              const rect = (node: Element) => node.getBoundingClientRect().toJSON() as DOMRect;
              return {
                id: row.dataset.conversationTurnId!,
                bubble: rect(bubble),
                stack: rect(stack),
                avatar: rect(avatar),
              };
            })
            .filter((row) => row !== null)
        );
        for (const { id, bubble: b, stack: s, avatar: a } of rows) {
          measured.add(id);
          expect(a.width, id).toBeGreaterThan(0);
          expect(b.right, id).toBeLessThanOrEqual(a.left - 4);
          expect(Math.abs(b.right - s.right), id).toBeLessThanOrEqual(0.5);
          expect(b.left, id).toBeGreaterThanOrEqual(s.left - 0.5);
          expect(b.width, id).toBeLessThanOrEqual(800.5);
        }
        const before = await scrollTop();
        if (before === 0) break;
        await page.mouse.wheel(0, -box.height / 2);
        // Rows measured on mount can re-anchor the offset, so wait for movement only.
        await expect.poll(scrollTop).not.toBe(before);
      }
      expect(measured.size).toBe(SENT_ROW_COUNT);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true
      );
    });
  }
}

test('a continuous selection across text rows in one response is quoted in full', async ({
  page,
}) => {
  await openQuoteStory(page);
  await expect(input(page)).toBeVisible();
  await page.evaluate(() => {
    const rows = document.querySelectorAll(
      '[data-conversation-turn-id="quote-source-11"] [data-message-quote-text]'
    );
    const start = rows[0]!.querySelector('p')!.firstChild!;
    const end = rows[1]!.querySelector('p')!.firstChild!;
    getSelection()!.setBaseAndExtent(start, 0, end, end.textContent!.length);
  });
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  const expected = await copiedDraft(page);
  expect(expected).toContain('Passage 11:');
  expect(expected).toContain('**Critical** [guide](https://example.com/guide)');
  expect(expected).toContain('* First item\n* Second item');
  expect(expected).toContain('```ts\nconst stable = true;\n```');
  expect(expected).toContain('A second rendered passage in the same response.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const bubble = page.locator('[data-user-message-bubble]').last();
  await bubble.getByRole('button').filter({ hasText: 'Passage ' }).click();
  await expect(bubble).not.toContainText('**Critical**');
  await expect(
    page.locator('[data-conversation-turn-id="quote-source-11"] [data-quote-source-highlight]')
  ).toHaveCount(2);
});

test('a sent quote whose origin is missing opens a read-only snapshot dialog instead of expanding inline', async ({
  page,
}) => {
  await openQuoteStory(page, 'markdown-and-truncation');
  const bubble = page.locator('[data-user-message-bubble]').last();
  await bubble.getByRole('button').filter({ hasText: 'Feature Status' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-quote-fallback-snapshot]')).toContainText(
    'Table cell content'
  );
  await expect(bubble).not.toContainText('| Feature | Status |');
});

test('a continuous narration selection across activity rows in one live turn is quoted without the tool chrome', async ({
  page,
}) => {
  // A tall viewport keeps every row of the live turn mounted at once: the quote
  // gate rejects selections whose interval is not fully mounted, so dragging
  // across a partially virtualized turn is not what this verifies.
  await page.setViewportSize({ width: 1280, height: 3200 });
  await openQuoteStory(page, 'live-narration');
  await expect(input(page)).toBeVisible();
  // The streaming renderer wraps prose in per-character nodes, and the
  // selection-hold re-render normalizes a one-shot programmatic selection.
  // Mirror a real drag instead: prime a small selection so the hold activates,
  // wait for that render to settle, then extend across the rows.
  await page
    .locator('[data-conversation-turn-id="quote-source-live"] [data-message-quote-text] p')
    .first()
    .waitFor();
  await page.waitForTimeout(4000);
  await page.evaluate(() => {
    const rows = document.querySelectorAll(
      '[data-conversation-turn-id="quote-source-live"] [data-message-quote-text]'
    );
    const walker = document.createTreeWalker(rows[0]!, NodeFilter.SHOW_TEXT);
    const start = walker.nextNode()!;
    getSelection()!.setBaseAndExtent(start, 0, start, Math.min(5, start.textContent.length));
  });
  await page.waitForTimeout(900);
  const rowsMounted = await page.evaluate(() => {
    const rows = document.querySelectorAll(
      '[data-conversation-turn-id="quote-source-live"] [data-message-quote-text]'
    );
    const first = document.createTreeWalker(rows[0]!, NodeFilter.SHOW_TEXT).nextNode()!;
    const lastWalker = document.createTreeWalker(rows[rows.length - 1]!, NodeFilter.SHOW_TEXT);
    let end: Node | null = null;
    let node: Node | null;
    while ((node = lastWalker.nextNode())) end = node;
    getSelection()!.setBaseAndExtent(first, 0, end!, end!.textContent!.length);
    return rows.length;
  });
  expect(rowsMounted).toBeGreaterThanOrEqual(3);
  const selectedText = await page.evaluate(() => getSelection()!.toString());
  expect(selectedText).toContain('While install runs');
  expect(selectedText).toContain('Reproduced in the fixture');
  // Same turn: the action offers a plain Quote, never "Quote passages separately".
  await expect(
    page.getByRole('button', { name: 'Quote passages separately', exact: true })
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  const expected = await copiedDraft(page);
  expect(expected).toContain('While install runs');
  expect(expected).toContain('Rows are rendering now.');
  expect(expected).toContain('Reproduced in the fixture');
  // Tool titles and activity summaries are process chrome, not narration prose.
  expect(expected).not.toContain('Read settings.ts');
  expect(expected).not.toContain('Measure row geometry');
  expect(expected).not.toContain('measure-rows');
});
test('a selection across separate message regions explains the boundary without truncating the draft', async ({
  page,
}) => {
  await openQuoteStory(page);
  await expect(input(page)).toBeVisible();
  const draft = await composerText(input(page));
  await page.evaluate(() => {
    const start = document.querySelector(
      '[data-conversation-turn-id="quote-source-10"] p'
    )!.firstChild!;
    const end = document.querySelector(
      '[data-conversation-turn-id="quote-source-11"] p'
    )!.firstChild!;
    getSelection()!.setBaseAndExtent(start, 0, end, end.textContent!.length);
  });
  const action = page.getByRole('button', { name: 'Quote passages separately', exact: true });
  await expect(action).toBeVisible();
  await action.click();
  await expectComposerText(input(page), draft);
});

/** Text painted by the draft highlight, joined per message block. */
const highlighted = (page: Page) =>
  page.evaluate(() =>
    Array.from(CSS.highlights.get('lody-quote-draft') ?? [], (range) => range.toString())
      .join('|')
      .replace(/\s+/g, ' ')
  );

/** Drag from the start of one text to the end of another, then press Quote. */
async function quoteBetween(page: Page, from: string, to = from, occurrence = 0) {
  const points = await page.evaluate(
    ([startText, endText, skip]) => {
      const block = document.querySelector('[data-conversation-turn-id="highlight-59"]')!;
      const find = (text: string) => {
        let left = skip as number;
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          for (let at = node.data.indexOf(text); at >= 0; at = node.data.indexOf(text, at + 1)) {
            if (left-- > 0) continue;
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + text.length);
            return Array.from(range.getClientRects());
          }
        }
        throw new Error(`Missing text: ${text}`);
      };
      const start = find(startText as string)[0]!;
      const end = find(endText as string).at(-1)!;
      return [
        start.left + 0.5,
        start.top + start.height / 2,
        end.right - 0.5,
        end.top + end.height / 2,
      ];
    },
    [from, to, occurrence] as const
  );
  await page.mouse.move(points[0]!, points[1]!);
  await page.mouse.down();
  await page.mouse.move(points[2]!, points[3]!, { steps: 8 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await expect(input(page)).toBeFocused();
}

for (const theme of ['light', 'dark']) {
  test(`quoted passages stay highlighted until their draft quote is gone in ${theme} mode`, async ({
    page,
  }, testInfo) => {
    await openQuoteStory(page, 'draft-highlights', `&globals=theme:${theme}`);
    await expect(page.getByText('Open feedback')).toBeVisible();

    const fork = 'Add |Fork to New Session| next to |Fork to New Tab';
    await quoteBetween(page, 'Add ', 'Fork to New Tab');
    await expect.poll(() => highlighted(page)).toBe(fork);
    // Only the selected copy of a repeated sentence.
    await quoteBetween(page, 'Repeated sentence.', 'Repeated sentence.', 1);
    expect(await highlighted(page)).toBe(`${fork}|Repeated sentence.`);
    const before = await page.evaluate(() => {
      const range = [...CSS.highlights.get('lody-quote-draft')!].at(-1) as Range;
      return range.startOffset;
    });
    expect(before).toBe('Repeated sentence. '.length);
    // Overlaps the first quote.
    await quoteBetween(page, 'Fork to New Session');
    await quoteBetween(page, 'The task stops', 'further output.');
    const stops = 'The task stops halfway with no further output.';
    expect(await highlighted(page)).toBe(`${fork}|Repeated sentence.|Fork to New Session|${stops}`);
    await page.screenshot({ path: testInfo.outputPath(`draft-highlights-before-${theme}.png`) });

    // Chips follow quoting order; remove the first, whose passage the third overlaps.
    await input(page).press('ControlOrMeta+Home');
    await input(page).press('Delete');
    await expect
      .poll(() => highlighted(page))
      .toBe(`Repeated sentence.|Fork to New Session|${stops}`);
    await page.screenshot({ path: testInfo.outputPath(`draft-highlights-after-${theme}.png`) });
    await input(page).press('ControlOrMeta+z');
    await expect.poll(() => highlighted(page)).toContain(fork);

    // Across a formula and a code block, without the block's toolbar label.
    const formula = page.locator('[data-conversation-turn-id="highlight-59"] .katex-display');
    const formulaLayout = () =>
      formula.evaluate((node) => {
        const base = node.querySelector('.base')!.getBoundingClientRect();
        return [node.getBoundingClientRect().height, base.left, base.width];
      });
    const layout = await formulaLayout();
    await input(page).press('ControlOrMeta+End');
    await quoteBetween(page, 'A formula', 'const');
    await expect(formula.locator('[data-quote-draft-formula]')).toHaveCount(1);
    // Painting the formula as one box moves nothing.
    expect(await formulaLayout()).toEqual(layout);
    await expect
      .poll(async () => (await highlighted(page)).replace(/[|\s]/g, ''))
      .toMatch(/Aformula,thencode:const$/);

    // Unmounted by virtualization, then found again on return.
    const viewport = page.locator('.chat-scrollbar');
    await viewport.hover();
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, -20_000);
        return page.locator('[data-conversation-turn-id="highlight-59"]').count();
      })
      .toBe(0);
    await expect.poll(() => highlighted(page)).toBe('');
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, 20_000);
        return highlighted(page);
      })
      .toContain(fork);

    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expectComposerText(input(page), '');
    await expect.poll(() => highlighted(page)).toBe('');
  });
}

test('clicking a draft quote returns to its exact passage and flashes it', async ({
  page,
}, testInfo) => {
  // Shorter than the message, so reaching its first line is not enough.
  await page.setViewportSize({ width: 1000, height: 420 });
  await openQuoteStory(page, 'draft-highlights');
  const message = page.locator('[data-conversation-turn-id="highlight-59"]');
  const viewport = page.locator('.chat-scrollbar');
  const chips = input(page).locator('[data-mention-value]');
  const wheel = async (deltaY: number, done: () => Promise<boolean>) => {
    await viewport.hover();
    await expect
      .poll(async () => {
        await page.mouse.wheel(0, deltaY);
        return done();
      })
      .toBe(true);
  };
  /** The flashed copy: its text, where it starts, and whether it is on screen. */
  const flashed = () =>
    page.evaluate(() => {
      const range = [...(CSS.highlights.get('lody-quote-target') ?? [])][0] as Range | undefined;
      if (!range) return null;
      const area = document.querySelector('.chat-scrollbar')!.getBoundingClientRect();
      const rect = range.getBoundingClientRect();
      return {
        text: range.toString(),
        offset: range.startOffset,
        // Clear of the faded edges.
        visible: rect.top >= area.top + 48 && rect.bottom <= area.bottom - 48,
      };
    });
  const inView = (text: string) => async () => {
    const box = await message.getByText(text).first().boundingBox();
    const area = (await viewport.boundingBox())!;
    return box !== null && box.y > area.y + 8 && box.y + box.height < area.y + area.height - 48;
  };

  await wheel(-40, inView('Repeated sentence.'));
  await quoteBetween(page, 'Repeated sentence.', 'Repeated sentence.', 1);
  await wheel(-40, inView('Open feedback'));
  await quoteBetween(page, 'Open feedback');

  await wheel(-20_000, async () => (await message.count()) === 0);
  await chips.first().click();
  const second = { text: 'Repeated sentence.', offset: 'Repeated sentence. '.length };
  await expect.poll(flashed).toEqual({ ...second, visible: true });
  await page.screenshot({ path: testInfo.outputPath('draft-quote-jump.png') });
  // Another passage of the message already on screen, then back.
  await chips.nth(1).click();
  await expect.poll(flashed).toEqual({ text: 'Open feedback', offset: 0, visible: true });
  await chips.first().click();
  await expect.poll(flashed).toEqual({ ...second, visible: true });
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(chips).toHaveCount(2);
});

test('typing a Markdown quote, continuing and leaving it preserves the prompt and groups sent lines', async ({
  page,
}) => {
  await openQuoteStory(page);
  const composer = input(page);
  await composer.press('ControlOrMeta+a');
  await page.keyboard.type('> ');
  const lines = composer.locator('[data-markdown-quote]');
  await expect(lines).toHaveText(['']);
  await page.keyboard.insertText('第一行');
  await expect(lines).toHaveText(['第一行']);
  await expect(lines.first()).toHaveCSS('border-inline-start-style', 'solid');
  await composer.press('Shift+Enter');
  await page.keyboard.insertText('second line');
  await composer.press('Shift+Enter');
  await expectComposerText(composer, '第一行\nsecond line\n');
  await composer.press('Shift+Enter');
  await page.keyboard.insertText('What changed?');
  await expectComposerText(composer, '第一行\nsecond line\nWhat changed?');
  await expect(lines).toHaveCount(2);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const bubble = page.locator('[data-user-message-bubble]').last();
  await expect(bubble.locator('blockquote')).toHaveText('第一行\nsecond line');
  await expect(bubble.locator('blockquote')).toHaveCSS('border-inline-start-style', 'solid');
  const gap = await bubble
    .locator('blockquote')
    .evaluate(
      (quote) =>
        quote.nextElementSibling!.getBoundingClientRect().top - quote.getBoundingClientRect().bottom
    );
  expect(gap).toBeGreaterThanOrEqual(12);
  await expect(bubble).toContainText('What changed?');
  await expectComposerText(composer, '');
});

test('multiline text input separates prose from the quote without breaking the rail', async ({
  page,
}) => {
  await openQuoteStory(page);
  const composer = input(page);
  await composer.click();
  await composer.press('ControlOrMeta+a');
  await expect
    .poll(() => page.evaluate(() => window.getSelection()?.toString()))
    .toContain('Explain this passage');
  const text = 'Before\n> Line 1\n> Line 2\nAfter';
  await page.keyboard.insertText(text);
  const visible = 'Before\nLine 1\nLine 2\nAfter';
  await expectComposerText(composer, visible);
  const lines = composer.locator('[data-markdown-quote]');
  await expect(lines).toHaveText(['Line 1', 'Line 2']);
  const spacing = await lines.evaluateAll(([first, last]) => {
    const before = first!.previousElementSibling!;
    const after = last!.nextElementSibling!;
    const textBox = (node: Element) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getBoundingClientRect();
    };
    const top = first!.getBoundingClientRect();
    const bottom = last!.getBoundingClientRect();
    return {
      before: top.top - textBox(before).bottom,
      between: bottom.top - top.bottom,
      after: textBox(after).top - bottom.bottom,
    };
  });
  expect(spacing.before).toBeGreaterThanOrEqual(12);
  expect(spacing.between).toBe(0);
  expect(spacing.after).toBeGreaterThanOrEqual(12);
  await page.keyboard.type('!');
  await expectComposerText(composer, visible + '!');
});

test('pasted quotes leave fenced code and comparisons literal and retain a selected message chip', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Playwright clipboard permissions require Chromium');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openQuoteStory(page);
  const composer = input(page);
  await composer.press('ControlOrMeta+a');
  await page.keyboard.type('> Hello');
  await expectComposerText(composer, 'Hello');
  await composer.press('Shift+ArrowLeft');
  await composer.press('Shift+ArrowLeft');
  await composer.press('ControlOrMeta+c');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('lo');
  await composer.press('ControlOrMeta+a');
  await composer.press('ControlOrMeta+x');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('> Hello');
  await expectComposerText(composer, '');
  await expect(composer.locator('[data-markdown-quote]')).toHaveCount(0);
  const text = 'a > b\n```sh\n> output\n```\n>= 2\n> quoted ';
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await composer.press('ControlOrMeta+a');
  await composer.press('ControlOrMeta+v');
  await expectComposerText(composer, text.replace('> quoted', 'quoted'));
  await expect(composer.locator('[data-markdown-quote]')).toHaveText('quoted ');
  await composer.press('ControlOrMeta+a');
  await composer.press('ControlOrMeta+c');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  await composer.press('ArrowRight');
  await selectPassage(page, 11);
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await expect(composer.locator('[data-markdown-quote] [data-mention-value]')).toBeVisible();
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const bubble = page.locator('[data-user-message-bubble]').last();
  await expect(bubble.locator('blockquote')).toHaveCount(1);
  await expect(bubble).toContainText('> output');
  await expect(bubble.locator('blockquote [data-message-quote-chip]')).toBeVisible();
});

test('removing and undoing a Markdown prefix changes only the affected line', async ({ page }) => {
  await openQuoteStory(page);
  const composer = input(page);
  await composer.press('ControlOrMeta+a');
  await page.keyboard.type('> first');
  await composer.press('Shift+Enter');
  await composer.press('Backspace');
  await expectComposerText(composer, 'first\n');
  await expect(composer.locator('[data-markdown-quote]')).toHaveCount(1);
  await composer.press('ControlOrMeta+z');
  await expect(composer.locator('[data-markdown-quote]')).toHaveCount(2);
  await composer.press('ControlOrMeta+Shift+z');
  await expect(composer.locator('[data-markdown-quote]')).toHaveCount(1);
  await expectComposerText(composer, 'first\n');
  await page.keyboard.type('>= 3');
  await expectComposerText(composer, 'first\n>= 3');
  await expect(composer.locator('[data-markdown-quote]')).toHaveCount(1);
});

test('a hidden Markdown prefix takes one backspace and is replaced with the full selection', async ({
  page,
}) => {
  await openQuoteStory(page);
  const composer = input(page);
  const quote = composer.locator('[data-markdown-quote]');
  await composer.press('ControlOrMeta+a');
  await page.keyboard.type('> abc');
  await expect(quote).toHaveText('abc');
  for (let i = 0; i < 3; i++) await composer.press('ArrowLeft');
  await composer.press('Backspace');
  await expect(quote).toHaveCount(0);
  await expectComposerText(composer, 'abc');
  await composer.press('ControlOrMeta+z');
  await expect(quote).toHaveText('abc');
  await composer.press('ControlOrMeta+a');
  await page.keyboard.type('plain');
  await expect(quote).toHaveCount(0);
  await expectComposerText(composer, 'plain');
});

test('Escape keeps the Markdown quote and returns to prose in one undoable step', async ({
  page,
}) => {
  await openQuoteStory(page);
  const composer = input(page);
  await composer.press('ControlOrMeta+a');
  await page.keyboard.type('> first');
  await composer.press('Escape');
  await expect(composer).toBeFocused();
  await expectComposerText(composer, 'first\n');
  await composer.press('ControlOrMeta+z');
  await expectComposerText(composer, 'first');
  await composer.press('Shift+Enter');
  const lines = composer.locator('[data-markdown-quote]');
  await expect(lines).toHaveCount(2);
  await composer.press('Escape');
  await expect(lines).toHaveText(['first']);
  await page.keyboard.insertText('Question?');
  await expectComposerText(composer, 'first\nQuestion?');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  const bubble = page.locator('[data-user-message-bubble]').last();
  await expect(bubble.locator('blockquote')).toHaveText('first');
  await expect(bubble.locator('blockquote + p')).toHaveText('Question?');
});

test('the landing page lets Escape leave a Markdown quote before moving focus', async ({
  page,
}) => {
  await page.goto('/iframe.html?id=chat-chatlandingview--desktop-keyboard-nav&viewMode=story');
  const composer = page.locator('[data-lody-composer-input]');
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await composer.click();
  await page.keyboard.type('> quoted');
  await composer.press('Escape');
  await expect(composer).toBeFocused();
  await page.keyboard.insertText('Reply');
  await expectComposerText(composer, 'quoted\nReply');
  await expect(composer.locator('[data-markdown-quote]')).toHaveText(['quoted']);
  await composer.press('Escape');
  await expect(composer).not.toBeFocused();
});

test('Escape dismisses mentions before leaving a Markdown quote in the message editor', async ({
  page,
}) => {
  await page.goto('/iframe.html?id=ai-gui-usermessageeditor--with-mentions&viewMode=story');
  const composer = input(page);
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await composer.press('ControlOrMeta+a');
  await page.keyboard.type('> check @');
  const menu = page.getByRole('listbox');
  await expect(menu).toBeVisible();
  await composer.press('Escape');
  await expect(menu).toBeHidden();
  await expectComposerText(composer, 'check @');
  await page.keyboard.press('Escape');
  await expect(composer).toBeFocused();
  await page.keyboard.insertText('After');
  await expectComposerText(composer, 'check @\nAfter');
  await expect(composer.locator('[data-markdown-quote]')).toHaveText(['check @']);
});
