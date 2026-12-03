import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { measureTextareaScrollHeight } from '../../src/components/chat/textarea-measurement';
import { compensateConversationScroll } from '../../src/components/ai-gui/conversation-list/scroll-compensation';

test.describe('manual disclosures', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(90_000);
    // Transform the cold story/runtime graph before starting layout assertions.
    const warmup = await browser.newPage();
    try {
      await warmup.goto('/iframe.html');
      await warmup.evaluate(async () => {
        const modulePath = '/src/stories/ConversationViewStream.stories.tsx';
        await import(modulePath);
      });
    } finally {
      await warmup.close();
    }
  });

  for (const mobile of [false, true]) {
    for (const visibleDetailPixels of [0, 16]) {
      test(`command disclosure preserves its header (${mobile ? 'mobile' : 'desktop'}, visible detail=${visibleDetailPixels}px)`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: mobile ? 390 : 1100, height: 700 });
        await page.goto(
          `/iframe.html?id=sessions-conversationview--command-disclosure-${mobile ? 'mobile' : 'desktop'}&viewMode=story`
        );
        const viewport = page.locator('[data-conversation-scroll-engine]');
        await expect(viewport).toHaveAttribute('data-window-session-stream-ready', /.+/, {
          timeout: 20_000,
        });
        const turn = page.locator('[data-assistant-turn-id="synthetic-disclosure-turn"]');
        const group = turn.locator('button[data-conversation-disclosure="group"]').last();
        const groupY = await group.evaluate((el) => el.getBoundingClientRect().top);
        await group.click();
        await expect(group).toHaveAttribute('aria-expanded', 'true');
        await expect
          .poll(() => group.evaluate((el) => el.getBoundingClientRect().top))
          .toBeCloseTo(groupY, 0);
        const command = turn.locator('button[data-conversation-disclosure="inline"]').first();
        await expect(command).toBeVisible();
        await command.click();
        await expect(turn.locator('[data-tool-detail-sheet]')).toBeVisible();
        const inset = await command.evaluate(
          (button) =>
            button.nextElementSibling!.firstElementChild!.getBoundingClientRect().top -
            button.getBoundingClientRect().bottom
        );
        await command.click();
        await expect(command).toHaveAttribute('aria-expanded', 'false');
        // Position the header at the viewport edge using explicit reader input.
        await command.evaluate(
          (button, { visible, inset }) => {
            const viewport = button.closest<HTMLElement>('[data-conversation-scroll-engine]')!;
            viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
            viewport.scrollTop +=
              button.getBoundingClientRect().bottom -
              viewport.getBoundingClientRect().bottom +
              inset +
              visible;
          },
          { visible: visibleDetailPixels, inset }
        );
        await expect
          .poll(() =>
            command.evaluate((button, inset) => {
              const viewport = button.closest<HTMLElement>('[data-conversation-scroll-engine]')!;
              return (
                viewport.getBoundingClientRect().bottom -
                button.getBoundingClientRect().bottom -
                inset
              );
            }, inset)
          )
          .toBeCloseTo(visibleDetailPixels, 0);
        const before = await command.evaluate((el) => el.getBoundingClientRect().top);
        const box = await command.boundingBox();
        await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
        await expect(command).toHaveAttribute('aria-expanded', 'true');
        await expect(turn.locator('[data-tool-detail-sheet]')).toBeVisible();
        let expected = before - (mobile && visibleDetailPixels === 0 ? 96 : 0);
        await expect
          .poll(() => command.evaluate((el) => el.getBoundingClientRect().top))
          .toBeCloseTo(expected, 0);
        if (!mobile && visibleDetailPixels === 0) {
          // Read further into the long output before closing it near the end.
          expected = before - 160;
          await command.evaluate((button, target) => {
            const viewport = button.closest<HTMLElement>('[data-conversation-scroll-engine]')!;
            viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 1 }));
            viewport.scrollTop += button.getBoundingClientRect().top - target;
          }, expected);
          await expect
            .poll(() => command.evaluate((el) => el.getBoundingClientRect().top))
            .toBeCloseTo(expected, 0);
        }
        await command.click();
        await expect(command).toHaveAttribute('aria-expanded', 'false');
        await expect
          .poll(() => command.evaluate((el) => el.getBoundingClientRect().top))
          .toBeCloseTo(expected, 0);
        if (!mobile && visibleDetailPixels === 0) {
          const room = viewport.locator('[data-conversation-reply-room]');
          await expect
            .poll(() => room.evaluate((el) => el.getBoundingClientRect().height))
            .toBeGreaterThan(0);
          await page.locator('[data-scroll-to-latest]').click();
          await expect.poll(() => room.evaluate((el) => el.getBoundingClientRect().height)).toBe(0);
        }
      });
    }
  }
});

// This checks actual CSS overflow and anchor geometry with production controller
// transactions. Native iOS compositor momentum still needs device acceptance.
for (const change of ['growth', 'shrinkage'] as const) {
  test(`touch shifts for ${change} preserve physical offsets and never show a leading gap`, async ({
    page,
  }) => {
    await page.goto('/iframe.html');
    const result = await page.evaluate(async (change) => {
      const modulePath = '/src/lib/conversation-scroll/controller.ts';
      const { ScrollController } = (await import(
        modulePath
      )) as typeof import('../../src/lib/conversation-scroll/controller');
      document.body.innerHTML = `<style>
        body { margin: 0; }
        #viewport { height: 600px; width: 390px; overflow: auto; overflow-anchor: none; }
        #rows { position: relative; overflow-y: clip; overflow-anchor: none; }
      </style><div id="viewport"><div id="rows"></div></div>`;
      const viewport = document.querySelector<HTMLElement>('#viewport')!;
      const content = document.querySelector<HTMLElement>('#rows')!;
      const heights = Array(80).fill(100) as number[];
      let queued = true;
      const writes: number[] = [];
      const controller = new ScrollController({
        host: {
          readScrollTop: () => viewport.scrollTop,
          readScrollHeight: () => viewport.scrollHeight,
          readViewportHeight: () => viewport.clientHeight,
          readContentTop: () =>
            content.getBoundingClientRect().top -
            viewport.getBoundingClientRect().top +
            viewport.scrollTop,
          readPaddingBottom: () => 0,
          measure: (keys) =>
            keys.map(
              (key) => content.querySelector<HTMLElement>(`[data-key="${key}"]`)?.offsetHeight
            ),
          setContentShift: (shift) => {
            content.style.marginTop = `${-shift}px`;
          },
          setExtent: (height) => {
            content.style.height = `${height}px`;
          },
          setReplyRoom: () => {},
          writeScrollTop: (top) => {
            writes.push(top);
            viewport.scrollTop = top;
          },
          scrollBy: (delta) => {
            writes.push(delta);
            viewport.scrollBy({ top: delta, behavior: 'instant' });
          },
          requestCommit: () => {
            queued = true;
          },
          scheduleMicrotask: (callback) => queueMicrotask(callback),
          isSuppressed: () => false,
          prefersReducedMotion: () => true,
          requestFrame: (callback) => requestAnimationFrame(callback),
          cancelFrame: (handle) => cancelAnimationFrame(handle),
        },
      });
      const flush = () => {
        let count = 0;
        while (queued) {
          if (++count > 24) throw new Error('Unbounded layout');
          queued = false;
          const plan = controller.plan();
          content.replaceChildren(
            ...plan.indices.map((index, position) => {
              const row = document.createElement('div');
              row.dataset.key = `t${index}`;
              row.style.cssText = `position:absolute;top:${plan.offsets[position]}px;height:${heights[index]}px;width:100%`;
              row.textContent = `Synthetic history ${index}`;
              return row;
            })
          );
          controller.afterCommit();
        }
      };
      controller.syncRows(
        heights.map((_, index) => ({
          key: `t${index}`,
          turnId: `t${index}`,
          turnIndex: index,
          itemIndex: null,
          itemIdentity: null,
          firstItemIndex: null,
          placeholder: false,
          fixed: null,
          estimate: 100,
        })),
        1
      );
      flush();
      controller.jumpToIndex(40);
      flush();
      controller.setTouchActive(true);
      controller.release('touch-up');
      viewport.scrollTop -= 120;
      controller.onScrollEvent();
      flush();
      controller.setTouchActive(false, true);
      writes.length = 0;
      const top = viewport.scrollTop;
      const line = () => content.querySelector('[data-key="t40"]')!.getBoundingClientRect().top;
      const before = line();
      const resized = change === 'growth' ? 636 : 40;
      heights[35] = resized;
      content.querySelector<HTMLElement>('[data-key="t35"]')!.style.height = `${resized}px`;
      controller.onRowsResized([{ key: 't35', height: resized }]);
      flush();
      const during = {
        top: viewport.scrollTop,
        line: line(),
        writes: [...writes],
        height: viewport.scrollHeight,
        origin: content.style.marginTop,
      };
      // Growth is held at physical zero until the gesture ends; shrinkage is
      // absorbed while its gap is still an overscan away.
      viewport.scrollTop = change === 'growth' ? 0 : 400;
      controller.onScrollEvent();
      flush();
      const atEdge = content.style.marginTop;
      controller.onScrollEnd();
      flush();
      const boundary = {
        top: viewport.scrollTop,
        origin: content.style.marginTop,
        hit: document.elementFromPoint(100, 4)?.closest('[data-key]')?.getAttribute('data-key'),
      };
      controller.dispose();
      return { top, before, during, atEdge, boundary };
    }, change);
    expect(result.during.top).toBe(result.top);
    expect(result.during.line).toBe(result.before);
    expect(result.during.writes).toEqual([]);
    expect(result.during.height).toBe(8000);
    expect(result.during.origin).toBe(change === 'growth' ? '-536px' : '60px');
    expect(result.atEdge).toBe(change === 'growth' ? '-536px' : '0px');
    expect(result.boundary.top).toBe(change === 'growth' ? 536 : 340);
    expect(result.boundary.origin).toBe('0px');
    expect(result.boundary.hit).toBeTruthy();
  });
}

for (const timing of ['before native input', 'after native input'] as const) {
  test(`native wheel input keeps reading corrections (${timing})`, async ({
    page,
    browserName,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.setContent(`
    <style>
      body { margin: 0; }
      #viewport { height: 712px; overflow: auto; overflow-anchor: none; scrollbar-gutter: stable; }
      #above { height: 10000px; }
      .row { height: 100px; }
    </style>
    <div id="viewport"><div id="above"></div>
      ${Array.from({ length: 400 }, (_, i) => `<div class="row" id="row-${i}">Synthetic paragraph ${i}</div>`).join('')}
    </div>
  `);
    await page.addScriptTag({
      content: `window.compensateScroll = ${compensateConversationScroll.toString()}`,
    });
    await page.evaluate(
      ({ webKit, timing: inputTiming }) => {
        const viewport = document.querySelector<HTMLElement>('#viewport')!;
        const above = document.querySelector<HTMLElement>('#above')!;
        const state = {
          step: 0,
          running: true,
          reversals: [] as number[],
          corrections: 0,
          anchorDrifts: [] as number[],
          nativeProgress: [] as number[],
        };
        const testWindow = window as unknown as {
          compensationTest: typeof state;
          compensateScroll: typeof compensateConversationScroll;
        };
        testWindow.compensationTest = state;
        viewport.scrollTop = 30_000;
        // Route every wheel through the web process. This exposes the stale native
        // position reproducibly when a layout correction precedes its default action.
        viewport.addEventListener('wheel', () => {}, { passive: false });
        let previous = new Map<Element, number>();
        let correctedStep = -1;
        let correctedTop = viewport.scrollTop;
        const correct = () => {
          if (state.step > 0 && state.step % 12 === 0 && correctedStep !== state.step) {
            correctedStep = state.step;
            state.nativeProgress.push(correctedTop - viewport.scrollTop);
            const before = above.getBoundingClientRect().bottom;
            above.style.height = `${parseFloat(above.style.height || '10000') + 536}px`;
            testWindow.compensateScroll(viewport, 536, webKit);
            state.anchorDrifts.push(above.getBoundingClientRect().bottom - before);
            correctedTop = viewport.scrollTop;
            state.corrections++;
          }
        };
        if (inputTiming === 'after native input') viewport.addEventListener('scroll', correct);
        const sample = () => {
          if (!state.running) return;
          const next = new Map<Element, number>();
          for (const row of viewport.querySelectorAll('.row')) {
            const y = row.getBoundingClientRect().top;
            if (y < -100 || y > 712) continue;
            next.set(row, y);
            const before = previous.get(row);
            if (before !== undefined && y < before - 1) state.reversals.push(y - before);
          }
          previous = next;
          if (inputTiming === 'before native input') correct();
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      },
      { webKit: browserName === 'webkit', timing }
    );
    await page.mouse.move(190, 350);
    for (let step = 1; step <= 72; step++) {
      await page.evaluate((value) => {
        (window as unknown as { compensationTest: { step: number } }).compensationTest.step = value;
      }, step);
      await page.mouse.wheel(0, -160);
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
      );
    }
    await settleFrames(page, 12);
    const result = await page.evaluate(() => {
      const state = (
        window as unknown as {
          compensationTest: {
            running: boolean;
            reversals: number[];
            corrections: number;
            anchorDrifts: number[];
            nativeProgress: number[];
          };
        }
      ).compensationTest;
      state.running = false;
      const viewport = document.querySelector<HTMLElement>('#viewport')!;
      return {
        ...state,
        top: viewport.scrollTop,
        overflow: getComputedStyle(viewport).overflowY,
      };
    });
    expect(result.corrections).toBe(6);
    expect(result.reversals).toEqual([]);
    expect(result.anchorDrifts).toEqual(Array(6).fill(0));
    // wheel() dispatches input without awaiting its native animation. WebKit's
    // GTK and macOS ports do not turn the same input sequence into the same
    // completed distance. Check actual progress between corrections instead.
    expect(result.nativeProgress).toHaveLength(6);
    for (const distance of result.nativeProgress) expect(distance).toBeGreaterThan(0);
    expect(result.overflow).toBe('auto');
    await page.mouse.wheel(0, -160);
    await page.waitForFunction(
      (before) => document.querySelector<HTMLElement>('#viewport')!.scrollTop < before,
      result.top
    );
  });
}

test('composer measurement preserves the conversation layout and reading offset', async ({
  page,
}) => {
  await page.setContent(`
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; }
      .page { height: 720px; display: flex; flex-direction: column; }
      .view { flex: 1; min-height: 0; overflow: auto; overflow-anchor: none; }
      .content { height: 4000px; }
      textarea { width: 360px; padding: 0; border: 0; font: 16px/24px monospace;
                 height: 240px; resize: none; }
    </style>
    <div class="page"><div class="view"><div class="content"></div></div>
      <textarea rows="1"></textarea></div>
  `);
  // Execute the production DOM helper in the browser, with actual wrapping
  // and flex sizing rather than jsdom's zero-valued layout properties.
  await page.addScriptTag({ content: measureTextareaScrollHeight.toString() });
  const result = await page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>('.view')!;
    const textarea = document.querySelector('textarea')!;
    const measure = (
      window as unknown as {
        measureTextareaScrollHeight: typeof measureTextareaScrollHeight;
      }
    ).measureTextareaScrollHeight;
    const values = [
      Array.from({ length: 10 }, (_, i) => `synthetic ${i}`).join('\n'),
      'wrapped words '.repeat(80),
      '中英文 mixed text '.repeat(60) + '\n',
    ];
    const samples = values.map((value) => {
      textarea.style.height = '240px';
      textarea.value = value;
      viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - 80;
      const before = { top: viewport.scrollTop, height: viewport.clientHeight };
      const measured = measure(textarea, getComputedStyle(textarea));
      const after = { top: viewport.scrollTop, height: viewport.clientHeight };
      // Reference height, sampled only after asserting the mirror's unchanged
      // geometry. This live reset reproduces the old layout/clamp defect.
      textarea.style.height = 'auto';
      const reference = textarea.scrollHeight;
      const clamped = viewport.scrollTop;
      return { before, after, measured, reference, clamped };
    });
    return { samples, textareas: document.querySelectorAll('textarea').length };
  });
  for (const sample of result.samples) {
    expect(sample.after).toEqual(sample.before);
    expect(sample.measured).toBe(sample.reference);
    expect(sample.clamped).toBeLessThan(sample.before.top);
  }
  expect(result.textareas).toBe(1);
});

// Load the real rules without imports that require Storybook's CSS pipeline.
const markdownStyles = readFileSync(
  new URL('../../src/style/index.css', import.meta.url),
  'utf8'
).replace(/^@import .*$/gm, '');

for (const active of [false, true]) {
  for (const tall of [false, true]) {
    const state = `${active ? 'active' : 'inactive'}, ${tall ? 'tall' : 'fitting'}`;
    test(`Mermaid scroll chaining (${state})`, async ({ page }) => {
      await page.setViewportSize({ width: 900, height: 900 });
      // Isolate native scroll chaining: jsdom wheel dispatch cannot exercise it.
      // The SVG dimensions are synthetic; the diagram DOM matches the renderer.
      await page.setContent(`
        <style>
          #conversation { height: 700px; width: 500px; overflow: auto; }
          .spacer { height: 600px; }
        </style>
        <div id="conversation">
          <div class="spacer"></div>
          <div class="markdown-renderer">
            <div data-streamdown="mermaid" ${active ? 'data-lody-canvas="active"' : ''}>
              <div><div data-streamdown="mermaid-svg">
                <svg width="200" height="${tall ? 1200 : 120}"></svg>
              </div></div>
            </div>
          </div>
          <div class="spacer"></div>
        </div>
      `);
      await page.addStyleTag({ content: markdownStyles });
      const conversation = page.locator('#conversation');
      const diagram = page.locator('[data-streamdown="mermaid"] > div');
      const scrollTop = () => conversation.evaluate((element) => element.scrollTop);

      await conversation.evaluate((element) => {
        element.scrollTop = 550;
      });
      await diagram.hover();
      if (tall) {
        await page.mouse.wheel(0, 80);
        await expect
          .poll(() => diagram.evaluate((element) => element.scrollTop))
          .toBeGreaterThan(0);
        expect(await scrollTop()).toBe(550);
      }

      for (const direction of [-1, 1]) {
        await conversation.evaluate((element) => {
          element.scrollTop = 550;
        });
        await diagram.evaluate((element, down) => {
          element.scrollTop = down ? element.scrollHeight : 0;
        }, direction > 0);
        await diagram.hover();
        await page.mouse.wheel(0, direction * 80);
        await expect.poll(async () => ((await scrollTop()) - 550) * direction).toBeGreaterThan(0);
      }
    });
  }
}

/**
 * The conversation scroll engine in a real browser (scroll-engine note,
 * verification step 5). The central assertion is observed every
 * animation frame, not only at the end: every sampled line of the viewport's
 * content area has a row under it — the conversation is never blank.
 */

const OPEN = '/iframe.html?id=sessions-conversationview--open-long-conversation&viewMode=story';
const SWITCH =
  '/iframe.html?id=sessions-conversationview--switch-between-long-conversations&viewMode=story';

/** Start recording, every animation frame, how many sampled lines have no row under them. */
async function startBlankSampler(page: Page) {
  await page.evaluate(() => {
    const frames: number[] = [];
    let running = true;
    const sample = () => {
      if (!running) return;
      const viewport = document.querySelector<HTMLElement>('[data-conversation-scroll-engine]');
      const content = viewport?.firstElementChild as HTMLElement | null | undefined;
      if (viewport && content) {
        const view = viewport.getBoundingClientRect();
        const rows = content.getBoundingClientRect();
        const style = getComputedStyle(viewport);
        const top = Math.max(view.top + (parseFloat(style.paddingTop) || 0), rows.top) + 2;
        const bottom =
          Math.min(view.bottom - (parseFloat(style.paddingBottom) || 0), rows.bottom) - 2;
        const x = view.left + view.width / 2;
        let blank = 0;
        for (let y = top; y < bottom; y += 16) {
          const hit = document.elementFromPoint(x, y);
          if (!hit?.closest('[data-virtual-index]')) blank += 1;
        }
        frames.push(blank);
      } else {
        frames.push(-1);
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    Object.assign(window, {
      __stopBlankSampler: () => {
        running = false;
        return frames;
      },
    });
  });
}

async function stopBlankSampler(page: Page): Promise<number[]> {
  return page.evaluate(() =>
    (window as unknown as { __stopBlankSampler: () => number[] }).__stopBlankSampler()
  );
}

async function settleFrames(page: Page, frames = 10) {
  await page.evaluate(
    (count) =>
      new Promise<void>((resolve) => {
        let left = count;
        const tick = () => (--left <= 0 ? resolve() : requestAnimationFrame(tick));
        requestAnimationFrame(tick);
      }),
    frames
  );
}

/** The row under the viewport's top content line and its screen offset. */
async function topRow(page: Page) {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>('[data-conversation-scroll-engine]')!;
    const view = viewport.getBoundingClientRect();
    const y = view.top + (parseFloat(getComputedStyle(viewport).paddingTop) || 0) + 4;
    const row = document
      .elementFromPoint(view.left + view.width / 2, y)
      ?.closest<HTMLElement>('[data-virtual-index]');
    return row
      ? {
          key: row.dataset.conversationRowKey ?? '',
          top: Math.round(row.getBoundingClientRect().top),
        }
      : null;
  });
}

test('opens a 3,000-turn conversation at its end with no blank frame', async ({ page }) => {
  await page.goto(OPEN);
  await expect(page.getByTestId('view-ready')).toHaveText('view-ready', { timeout: 30_000 });
  await startBlankSampler(page);
  await page.getByTestId('open-conversation').click();
  await expect(page.locator('[data-conversation-scroll-engine]')).toBeVisible();
  await settleFrames(page, 20);
  const frames = (await stopBlankSampler(page)).filter((blank) => blank >= 0);
  expect(frames.length).toBeGreaterThan(0);
  expect(frames.filter((blank) => blank > 0)).toEqual([]);
  // Following: the viewport sits at the real bottom.
  const distance = await page
    .locator('[data-conversation-scroll-engine]')
    .evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  expect(distance).toBeLessThanOrEqual(1);
});

test('scrolls through history with the wheel and every frame stays covered', async ({ page }) => {
  await page.goto(OPEN);
  await expect(page.getByTestId('view-ready')).toHaveText('view-ready', { timeout: 30_000 });
  await page.getByTestId('open-conversation').click();
  const viewport = page.locator('[data-conversation-scroll-engine]');
  await expect(viewport).toBeVisible();
  await settleFrames(page);
  await viewport.hover();
  await startBlankSampler(page);
  for (let step = 0; step < 30; step++) {
    await page.mouse.wheel(0, -600);
    await settleFrames(page, 2);
  }
  await settleFrames(page, 10);
  const frames = (await stopBlankSampler(page)).filter((blank) => blank >= 0);
  expect(frames.filter((blank) => blank > 0)).toEqual([]);

  // Position, not only coverage: after each settled step, the row that was
  // under the top line moved down by exactly the wheel's distance — rows
  // hydrating or measured around it (placeholders included) never pull it.
  for (let step = 0; step < 10; step++) {
    const before = await topRow(page);
    expect(before).not.toBeNull();
    await page.mouse.wheel(0, -300);
    await settleFrames(page, 10);
    const top = await page
      .locator(`[data-conversation-row-key="${before!.key}"]`)
      .evaluate((row) => Math.round(row.getBoundingClientRect().top));
    expect(top - before!.top, `step ${step}, row ${before!.key}`).toBe(300);
  }
});

test('switching away and back restores the reading position with no blank frame', async ({
  page,
}) => {
  await page.goto(SWITCH);
  await expect(page.getByTestId('view-ready')).toHaveText('view-ready', { timeout: 60_000 });
  await page.getByTestId('select-conversation-0').click();
  const viewport = page.locator('[data-conversation-scroll-engine]');
  await expect(viewport).toBeVisible();
  await settleFrames(page);
  await viewport.hover();
  for (let step = 0; step < 12; step++) {
    await page.mouse.wheel(0, -700);
    await settleFrames(page, 2);
  }
  await settleFrames(page, 10);
  const before = await topRow(page);
  expect(before).not.toBeNull();

  await startBlankSampler(page);
  await page.getByTestId('select-conversation-1').click();
  await settleFrames(page, 10);
  await page.getByTestId('select-conversation-0').click();
  await settleFrames(page, 20);
  const frames = (await stopBlankSampler(page)).filter((blank) => blank >= 0);
  expect(frames.filter((blank) => blank > 0)).toEqual([]);

  const after = await topRow(page);
  expect(after?.key).toBe(before!.key);
  expect(Math.abs((after?.top ?? 0) - before!.top)).toBeLessThanOrEqual(2);
});

const WINDOWED =
  '/iframe.html?id=sessions-conversationview--extreme-conversation-windowed&viewMode=story';

test('outline jumps land their round at the top, far and near, while rows hydrate', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(WINDOWED);
  await page.waitForSelector('[data-outline-index]', { timeout: 60_000 });
  await settleFrames(page, 30);
  // Far, then near (the rows around the first target are hydrating), then back.
  for (const round of [400, 410, 1200, 1195, 10, 5]) {
    await page.locator(`[data-outline-index="${round}"]`).evaluate((element) => {
      (element as HTMLElement).click();
    });
    await settleFrames(page, 60);
    const landed = await page.evaluate((index) => {
      const viewport = document.querySelector('[data-message-selection-scroll]')!;
      const row = document.querySelector(`[data-conversation-turn-id="v-user-${index}"]`);
      const active = document.querySelector('[data-outline-index][aria-current]');
      return {
        distance: row
          ? Math.abs(row.getBoundingClientRect().top - viewport.getBoundingClientRect().top)
          : null,
        active: active ? Number(active.getAttribute('data-outline-index')) : null,
      };
    }, round);
    expect(landed, `round ${round}`).toEqual({ distance: expect.any(Number), active: round });
    expect(landed.distance!, `round ${round}`).toBeLessThanOrEqual(1);
  }
});

for (const width of [375, 1280]) {
  test(`created sessions retain their turn range and scroll in both states at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    await page.goto(
      '/iframe.html?id=sessions-sessionrelationcard--many-created-sessions&viewMode=story'
    );
    const panel = page.locator('[data-created-session-list]');
    const region = panel.getByRole('region');
    const toggle = panel.locator('button[aria-expanded]');
    await expect(page.locator('[data-visible-turn-range]')).toHaveAttribute(
      'data-visible-turn-range',
      '0:22'
    );
    await expect(panel.locator('[data-session-relation-card="opened"]')).toHaveCount(22);
    const collapsedHeight = await region.evaluate((element) => element.clientHeight);
    expect(
      await region.evaluate(
        (element) =>
          [...element.children].filter(
            (child) =>
              child.getBoundingClientRect().bottom <= element.getBoundingClientRect().bottom + 1
          ).length
      )
    ).toBe(5);
    for (const expanded of [false, true]) {
      if (expanded) await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
      expect(await region.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
        true
      );
      await region.hover();
      await page.mouse.wheel(0, 400);
      await expect.poll(() => region.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await region.evaluate((element) => {
        element.scrollTop = 0;
      });
    }
    expect(await region.evaluate((element) => element.clientHeight)).toBeGreaterThan(
      collapsedHeight
    );
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(await region.evaluate((element) => element.clientHeight)).toBe(collapsedHeight);
    expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(
      false
    );

    // At either edge of the list, the wheel keeps scrolling the conversation.
    const conversation = page.locator('[data-conversation-scroll-engine]');
    await conversation.evaluate((element) => {
      element.style.setProperty('height', '150px', 'important');
      element.style.setProperty('flex', 'none', 'important');
    });
    await expect
      .poll(() => conversation.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeGreaterThan(40);
    for (const direction of [1, -1]) {
      const start = await conversation.evaluate((element, down) => {
        element.scrollTop = down ? 0 : element.scrollHeight;
        return element.scrollTop;
      }, direction > 0);
      await region.evaluate((element, down) => {
        element.scrollTop = down ? element.scrollHeight : 0;
      }, direction > 0);
      const view = (await conversation.boundingBox())!;
      const list = (await region.boundingBox())!;
      const top = Math.max(view.y, list.y);
      const bottom = Math.min(view.y + view.height, list.y + list.height);
      expect(bottom - top).toBeGreaterThan(8);
      await page.mouse.move(list.x + list.width / 2, (top + bottom) / 2);
      await page.mouse.wheel(0, direction * 40);
      await expect
        .poll(
          async () =>
            ((await conversation.evaluate((element) => element.scrollTop)) - start) * direction
        )
        .toBeGreaterThan(0);
    }
  });
}

test.describe('sticky work-group summary headers', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(90_000);
    const warmup = await browser.newPage();
    try {
      await warmup.goto('/iframe.html');
      await warmup.evaluate(async () => {
        const modulePath = '/src/stories/ConversationViewStream.stories.tsx';
        await import(modulePath);
      });
    } finally {
      await warmup.close();
    }
  });

  test('pins expanded live and completed work groups below the session header across virtualization, handover, exit, collapse, and keyboard focus', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1100, height: 640 });
    await page.goto(
      '/iframe.html?id=sessions-conversationview--sticky-work-group-summary&viewMode=story'
    );
    const viewport = page.locator('[data-conversation-scroll-engine]');
    await expect(viewport).toHaveAttribute('data-window-session-stream-ready', /.+/, {
      timeout: 20_000,
    });

    const header = page.locator('[data-testid="synthetic-session-header"]');
    const composer = page.locator('[data-testid="synthetic-composer"]');
    const stickyRoot = page.locator('[data-sticky-work-group-header]');
    const stickyButton = stickyRoot.locator('[data-sticky-work-group-button]');

    const scrollViewportTo = async (targetTop: number) => {
      await viewport.evaluate((el, top) => {
        const delta = top - el.scrollTop;
        if (delta !== 0) el.dispatchEvent(new WheelEvent('wheel', { deltaY: delta }));
        el.scrollTop = top;
      }, targetTop);
    };

    const headerBottom = await header.evaluate((el) => el.getBoundingClientRect().bottom);
    const composerTop = await composer.evaluate((el) => el.getBoundingClientRect().top);

    // 1. Live in-progress ("Working") group opens expanded at the bottom and sticks below the session header.
    await expect(stickyRoot).toBeVisible();
    await expect(stickyRoot).toHaveAttribute('data-sticky-work-group-kind', 'worked_group_header');
    await expect(stickyButton).toHaveText(/Working/);
    await expect(stickyButton).toHaveAttribute('aria-expanded', 'true');
    const liveStickyRect = await stickyRoot.evaluate((el) => el.getBoundingClientRect());
    expect(liveStickyRect.top).toBeCloseTo(headerBottom, 0);
    expect(liveStickyRect.bottom).toBeLessThan(composerTop);

    // Clicking the sticky live header collapses it and restores the collapsed inline header at the top edge.
    const liveHeaderId = await stickyButton.getAttribute('data-sticky-work-group-button');
    expect(liveHeaderId).toBeTruthy();
    await stickyButton.click();
    await expect(stickyRoot).toHaveCount(0);
    const collapsedLiveInline = viewport.locator(`[data-work-group-header-id="${liveHeaderId}"]`);
    await expect(collapsedLiveInline).toBeVisible();
    await expect(collapsedLiveInline).toHaveAttribute('aria-expanded', 'false');
    const collapsedLiveTop = await collapsedLiveInline.evaluate(
      (el) => el.getBoundingClientRect().top
    );
    expect(collapsedLiveTop).toBeGreaterThanOrEqual(headerBottom - 1);
    expect(collapsedLiveTop).toBeLessThanOrEqual(headerBottom + 16);

    // 2. Scroll to top: completed turn ("Worked for 42s") is collapsed -> no sticky bar, normal layout preserved.
    await scrollViewportTo(0);
    await expect(stickyRoot).toHaveCount(0);
    const completedTurn = page.locator('[data-assistant-turn-id="sticky-completed-turn"]');
    const workedInline = completedTurn
      .locator('button[data-conversation-disclosure="group"]')
      .first();
    await expect(workedInline).toBeVisible();
    await expect(workedInline).toHaveText(/Worked for 42s/);
    await expect(workedInline).toHaveAttribute('aria-expanded', 'false');

    // Expand completed worked group while visible in viewport -> still NOT sticky until scrolled past.
    await workedInline.click();
    await expect(workedInline).toHaveAttribute('aria-expanded', 'true');
    await expect(stickyRoot).toHaveCount(0);

    // Expand the first nested activity group (60+ tool/thought items -> exceeds 800px virtualization overscan).
    const firstActivityInline = completedTurn
      .locator('button[data-conversation-disclosure="group"]')
      .nth(1);
    await expect(firstActivityInline).toHaveText(/Ran 36 commands/);
    const firstActivityId = await firstActivityInline.getAttribute('data-work-group-header-id');
    expect(firstActivityId).toBeTruthy();
    await firstActivityInline.click();
    await expect(firstActivityInline).toHaveAttribute('aria-expanded', 'true');

    // Scroll slightly past the outer worked-group header (still above the first activity group) -> outer sticks.
    const workedOffsetDelta = await workedInline.evaluate(
      (el) =>
        el.getBoundingClientRect().top -
        el.closest('[data-conversation-scroll-engine]')!.getBoundingClientRect().top +
        28
    );
    const currentTopAfterExpand = await viewport.evaluate((el) => el.scrollTop);
    await scrollViewportTo(currentTopAfterExpand + workedOffsetDelta);
    await expect(stickyRoot).toHaveAttribute('data-sticky-work-group-kind', 'worked_group_header');
    await expect(stickyButton).toHaveText(/Worked for 42s/);

    // Scroll deep into the 60-item nested activity group (>1100px past its header) so virtualization unmounts the inline header.
    const deepOffset = await viewport.evaluate((el) => el.scrollTop + 1150);
    await scrollViewportTo(deepOffset);
    await expect(stickyRoot).toHaveAttribute(
      'data-sticky-work-group-kind',
      'activity_group_header'
    );
    await expect(stickyButton).toHaveText(/Ran 36 commands/);
    await expect(viewport.locator(`[data-work-group-header-id="${firstActivityId}"]`)).toHaveCount(
      0
    );

    // 3. Click the sticky nested activity header to collapse while unmounted:
    // inline activity header mounts cleanly BELOW the still-sticky outer "Worked for 42s" bar (zero occlusion).
    await stickyButton.click();
    const collapsedActivityInline = viewport.locator(
      `[data-work-group-header-id="${firstActivityId}"]`
    );
    await expect(collapsedActivityInline).toBeVisible();
    await expect(collapsedActivityInline).toHaveAttribute('aria-expanded', 'false');
    await expect(stickyRoot).toHaveAttribute('data-sticky-work-group-kind', 'worked_group_header');
    await expect(stickyButton).toHaveText(/Worked for 42s/);
    const outerSurfaceBottom = await stickyRoot
      .locator('[data-sticky-work-group-button]')
      .evaluate((el) => el.getBoundingClientRect().bottom);
    const nestedInlineTop = await collapsedActivityInline.evaluate(
      (el) => el.getBoundingClientRect().top
    );
    expect(nestedInlineTop).toBeGreaterThanOrEqual(outerSurfaceBottom - 2);

    // 4. Expand the adjacent second activity group and scroll into it -> sticky bar switches cleanly.
    const secondActivityInline = completedTurn
      .locator('button[data-conversation-disclosure="group"]')
      .nth(2);
    await expect(secondActivityInline).toHaveText(/Ran 12 commands/);
    await secondActivityInline.click();
    await expect(secondActivityInline).toHaveAttribute('aria-expanded', 'true');
    const intoSecondOffset = await secondActivityInline.evaluate(
      (el) =>
        el.closest<HTMLElement>('[data-conversation-scroll-engine]')!.scrollTop +
        (el.getBoundingClientRect().top -
          el.closest<HTMLElement>('[data-conversation-scroll-engine]')!.getBoundingClientRect()
            .top) +
        140
    );
    await scrollViewportTo(intoSecondOffset);
    await expect(stickyRoot).toHaveAttribute(
      'data-sticky-work-group-kind',
      'activity_group_header'
    );
    await expect(stickyButton).toHaveText(/Ran 12 commands/);

    // 5. Scroll past the worked group into final answer prose:
    //    - while the last work row is leaving the top edge, the sticky bar pushes up and stays above the final answer;
    //    - once the final answer reaches the top edge, the sticky bar exits completely without occluding prose.
    const finalAnswer = completedTurn.getByText(/STICKY-FINAL-ANSWER-1/);
    for (let step = 0; step < 12; step += 1) {
      if ((await finalAnswer.count()) > 0) break;
      const nextTop = await viewport.evaluate((el) => el.scrollTop + 450);
      await scrollViewportTo(nextTop);
    }
    const approachingFinalDelta = await finalAnswer.evaluate(
      (el) =>
        el.getBoundingClientRect().top -
        el.closest<HTMLElement>('[data-conversation-scroll-engine]')!.getBoundingClientRect().top -
        20
    );
    const beforeFinalTop = await viewport.evaluate((el) => el.scrollTop);
    await scrollViewportTo(beforeFinalTop + approachingFinalDelta);
    await expect(finalAnswer).toBeVisible();
    if ((await stickyRoot.count()) > 0) {
      const [stickyBottom, answerTop] = await Promise.all([
        stickyButton.evaluate((el) => el.getBoundingClientRect().bottom),
        finalAnswer.evaluate((el) => el.getBoundingClientRect().top),
      ]);
      expect(stickyBottom).toBeLessThanOrEqual(answerTop + 1);
    }

    const pastGroupDelta = await finalAnswer.evaluate(
      (el) =>
        el.getBoundingClientRect().top -
        el.closest<HTMLElement>('[data-conversation-scroll-engine]')!.getBoundingClientRect().top +
        8
    );
    const currentTopBeforeExit = await viewport.evaluate((el) => el.scrollTop);
    await scrollViewportTo(currentTopBeforeExit + pastGroupDelta);
    await expect(finalAnswer).toBeVisible();
    await expect(stickyRoot).toHaveCount(0);

    // 6. Keyboard & accessibility: scroll back into the outer worked group, focus sticky button, press Enter to collapse.
    // Focus must transfer cleanly to the collapsed inline header button (not document.body), and Space re-expands it.
    await scrollViewportTo(currentTopAfterExpand + workedOffsetDelta);
    await expect(stickyRoot).toHaveAttribute('data-sticky-work-group-kind', 'worked_group_header');
    const workedHeaderId = await stickyButton.getAttribute('data-sticky-work-group-button');
    expect(workedHeaderId).toBeTruthy();
    await stickyButton.focus();
    await expect(stickyButton).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(stickyRoot).toHaveCount(0);
    const restoredWorkedInline = viewport.locator(
      `[data-work-group-header-id="${workedHeaderId}"]`
    );
    await expect(restoredWorkedInline).toBeVisible();
    await expect(restoredWorkedInline).toHaveAttribute('aria-expanded', 'false');
    await expect(restoredWorkedInline).toBeFocused();

    // Pressing Space on the focused inline header re-expands it cleanly.
    await page.keyboard.press('Space');
    await expect(restoredWorkedInline).toHaveAttribute('aria-expanded', 'true');
  });
});
