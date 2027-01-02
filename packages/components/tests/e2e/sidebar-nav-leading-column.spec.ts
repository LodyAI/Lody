import { devices, expect, test } from '@playwright/test';

test('sidebar footer controls share one desktop height and inset across identity states', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 500 });
  for (const theme of ['light', 'dark']) {
    for (const story of ['default', 'long-name', 'syncing', 'local-identity']) {
      await page.goto(
        `/iframe.html?id=components-sidebarfooter--${story}&viewMode=story&globals=theme:${theme}`
      );
      const footer = page.locator('[data-sidebar-footer]');
      await expect(footer).toBeVisible();
      for (const fontSize of [12, 14, 18]) {
        await page.evaluate(
          (size) => document.documentElement.style.setProperty('--ui-font-size', `${size}px`),
          fontSize
        );
        const geometry = await footer.evaluate((element) => {
          const box = (node: Element) => {
            const rect = node.getBoundingClientRect();
            return {
              left: rect.left,
              right: rect.right,
              width: rect.width,
              height: rect.height,
              centerY: rect.y + rect.height / 2,
            };
          };
          const identity = element.querySelector(
            '[data-workspace-switcher-trigger], [data-workspace-identity]'
          )!;
          return {
            footer: box(element),
            identity: box(identity),
            actions: Array.from(element.querySelectorAll('button[aria-label]')).map((button) => ({
              ...box(button),
              glyph: box(button.querySelector('svg')!),
            })),
            overflow: element.scrollWidth > element.clientWidth,
          };
        });
        expect(geometry.identity.height).toBe(28);
        expect(geometry.footer.height).toBeLessThanOrEqual(37);
        expect(geometry.identity.left - geometry.footer.left).toBe(12);
        expect(geometry.footer.right - geometry.actions[2].right).toBe(12);
        expect(geometry.overflow).toBe(false);
        expect(geometry.actions).toHaveLength(3);
        const controls = [geometry.identity, ...geometry.actions];
        for (let index = 1; index < controls.length; index += 1) {
          expect(controls[index].left - controls[index - 1].right).toBe(4);
        }
        for (const action of geometry.actions) {
          expect(action.width).toBe(28);
          expect(action.height).toBe(28);
          expect(action.glyph.width).toBe(16);
          expect(action.glyph.height).toBe(16);
          expect(Math.abs(action.centerY - geometry.identity.centerY)).toBeLessThan(0.5);
        }
      }
      if (story === 'local-identity') {
        await expect(footer.locator('[data-workspace-switcher-trigger]')).toHaveCount(0);
      } else {
        const trigger = footer.locator('[data-workspace-switcher-trigger]');
        await trigger.focus();
        await page.keyboard.press('Enter');
        await expect(page.getByRole('menuitemradio').first()).toBeVisible();
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menuitemradio').first()).toBeHidden();
        await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      }
    }
  }
});

test('sidebar footer keeps mobile actions as 48px touch targets', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 600 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  try {
    await page.goto('/iframe.html?id=components-sidebarfooter--default&viewMode=story');
    const footer = page.locator('[data-sidebar-footer]');
    for (const name of ['Help', 'Archive', 'Settings']) {
      const action = footer.getByRole('button', { name, exact: true });
      await expect(action).toBeVisible();
      const box = await action.boundingBox();
      const glyph = await action.locator('svg').boundingBox();
      expect(box?.width).toBe(48);
      expect(box?.height).toBe(48);
      expect(glyph?.width).toBe(20);
      expect(glyph?.height).toBe(20);
    }
    await expect(footer.locator('[data-workspace-switcher-trigger]')).toHaveCount(0);
    await footer.getByRole('button', { name: 'Archive', exact: true }).tap();
    await expect(footer.getByRole('button', { name: 'Leave Archive' })).toHaveAttribute(
      'aria-current',
      'page'
    );
    await footer.getByRole('button', { name: 'Help', exact: true }).tap();
    await expect(page.getByRole('menuitem', { name: 'Docs' })).toBeVisible();
  } finally {
    await context.close();
  }
});

test.describe('compact navigation modal', () => {
  test.use({ viewport: { width: 500, height: 745 } });

  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/iframe.html?id=layout-compactnavigationdialog--default&viewMode=story');
  });

  test('keeps Tab, Shift+Tab, programmatic focus and pointer presses off the background', async ({
    page,
  }) => {
    const opener = page.getByRole('button', { name: 'Show navigation sidebar' });
    const navigation = page.getByRole('dialog', { name: 'Navigation Menu', exact: true });
    for (let repeat = 0; repeat < 2; repeat += 1) {
      await opener.click();
      await expect(navigation).toBeVisible();
      const first = navigation.getByRole('button', { name: 'New Chat' });
      const last = navigation.getByRole('button', { name: 'Settings', exact: true });
      await expect(first).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(last).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(first).toBeFocused();
      const background = page.locator('[data-focus-scope="workspace-content"]');
      await expect(background).toHaveAttribute('inert', '');
      await background
        .getByRole('button', { name: 'Machine', includeHidden: true, exact: true })
        .evaluate((button) => button.focus());
      await expect(first).toBeFocused();
      await expect(page.getByRole('dialog', { name: 'Background machine picker' })).toHaveCount(0);
      await page.keyboard.press('Enter');
      await expect(navigation).toBeHidden();
      await expect(page.getByRole('dialog', { name: 'Background machine picker' })).toHaveCount(0);
      await expect(opener).toBeFocused();
      await expect(background).not.toHaveAttribute('inert');
    }
    await opener.click();
    // The uncovered right-hand part of the backdrop dismisses navigation.
    await page.mouse.click(450, 300);
    await expect(navigation).toBeHidden();
    await expect(page.getByRole('dialog', { name: 'Background machine picker' })).toHaveCount(0);
    await expect(opener).toBeFocused();
    await page.getByRole('button', { name: 'Machine', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Background machine picker' })).toBeVisible();
  });

  test('dismisses a nested popup or dialog before navigation and keeps focus in navigation', async ({
    page,
  }) => {
    await page.getByRole('button', { name: 'Show navigation sidebar' }).click();
    const navigation = page.getByRole('dialog', { name: 'Navigation Menu', exact: true });
    const machine = navigation.getByRole('button', { name: 'Navigation machine' });
    await machine.click();
    await expect(page.getByRole('button', { name: 'Demo machine' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Demo machine' })).toBeHidden();
    await expect(navigation).toBeVisible();
    await expect
      .poll(() => navigation.evaluate((dialog) => dialog.contains(document.activeElement)))
      .toBe(true);
    const settings = navigation.getByRole('button', { name: 'Settings', exact: true });
    await settings.click();
    await expect(page.getByRole('dialog', { name: 'Nested settings' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Nested settings' })).toBeHidden();
    await expect(navigation).toBeVisible();
    await expect(settings).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(navigation).toBeHidden();
    await expect(page.getByRole('button', { name: 'Show navigation sidebar' })).toBeFocused();
  });

  test('falls back to the content scope when the opener disappears', async ({ page }) => {
    await page.getByRole('button', { name: 'Show navigation sidebar' }).click();
    await page.getByRole('button', { name: 'Remove opener and close' }).click();
    await expect(page.getByRole('dialog', { name: 'Navigation Menu', exact: true })).toBeHidden();
    await expect(page.locator('[data-focus-scope="workspace-content"]')).toBeFocused();
  });

  test('restores focus and releases the modal after an animated close', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const opener = page.getByRole('button', { name: 'Show navigation sidebar' });
    await opener.click();
    const navigation = page.getByRole('dialog', { name: 'Navigation Menu', exact: true });
    await expect(navigation.getByRole('button', { name: 'New Chat' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(navigation).toBeHidden();
    await expect(opener).toBeFocused();
    await expect(page.locator('[data-focus-scope="workspace-content"]')).not.toHaveAttribute(
      'inert'
    );
  });
});

/* The sidebar's leading elements share one column: every nav row's icon box
   starts on the same X as the header wordmark's text, and the row labels sit
   one icon-width-plus-gap past it. The oversized w-5 icon slot previously
   padded the 16px glyph 2px inward, pushing all three nav icons right of the
   axis the wordmark, group labels and project rows already share. */
test('nav icons sit on the sidebar leading column', async ({ page }) => {
  await page.goto('/iframe.html?id=components-lodysidebar--default&viewMode=story');
  const wordmark = page.locator('span[aria-label="Lody"]');
  await expect(wordmark).toBeVisible();
  // The span carries px-2; its text — the 'L' — starts at the padding edge.
  const axis = await wordmark.evaluate(
    (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft)
  );
  const rows = page.getByRole('button', { name: /^(Home|Schedules|Search)$/ });
  await expect(rows).toHaveCount(3);
  for (let i = 0; i < 3; i += 1) {
    const row = rows.nth(i);
    const iconLeft = await row
      .locator('svg')
      .first()
      .evaluate((el) => el.getBoundingClientRect().left);
    expect(Math.abs(iconLeft - axis)).toBeLessThanOrEqual(1);
    const labelLeft = await row
      .locator('span.truncate')
      .evaluate((el) => el.getBoundingClientRect().left);
    // 16px icon + the row's gap lands the label on the shared text column.
    expect(Math.abs(labelLeft - (axis + 24))).toBeLessThanOrEqual(1);
  }
});

/* A row's last trailing mark — PR icon, a worktree glyph or idle mark with no
   PR after it, or a status mark — centres on one column, so a column of rows
   reads as a straight edge. */
test('session rows centre their last trailing mark on one column', async ({ page }) => {
  const measureCentres = async (story: string, expectedSlots: number, expectedIdle: number) => {
    await page.goto(`/iframe.html?id=${story}&viewMode=story`);
    await expect(page.locator('[data-session-idle]')).toHaveCount(expectedIdle, {
      timeout: 30_000,
    });
    const slots = page.locator('[data-session-row-end-slot]');
    await expect(slots).toHaveCount(expectedSlots);
    const centres = await slots.evaluateAll((nodes) => {
      const isVisibleInSlot = (el: Element, root: Element) => {
        let cur: Element | null = el;
        while (cur && cur !== root) {
          if (parseFloat(getComputedStyle(cur).opacity) === 0) return false;
          cur = cur.parentElement;
        }
        return true;
      };
      return nodes.map((slot) => {
        const marks = Array.from(slot.querySelectorAll('svg, [data-session-row-indicator]')).filter(
          (mark) =>
            mark.getBoundingClientRect().width > 0 &&
            !mark.parentElement?.closest('svg') &&
            isVisibleInSlot(mark, slot)
        );
        const last = marks.reduce((a, b) =>
          b.getBoundingClientRect().right > a.getBoundingClientRect().right ? b : a
        );
        const box = last.getBoundingClientRect();
        return box.left + box.width / 2;
      });
    });
    for (const centre of centres) expect(Math.abs(centre - centres[0]!)).toBeLessThanOrEqual(0.5);
  };

  await measureCentres('sidebar-row-end-slot--trailing-column', 6, 2);
  await measureCentres('sidebar-row-end-slot--section-rows', 8, 3);
});

test('numbered Control pills fit between the truncated session title and the row edge', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/iframe.html?id=sidebar-shortcut-pills--pill-gallery&viewMode=story');
  const pill = page.locator('[data-sidebar-shortcut-platform="windows"]');
  const row = page.locator('[data-sidebar-session-id="gal-2"]').filter({ has: pill });
  await expect(row).toBeVisible({ timeout: 30_000 });
  const title = row.getByText('Long conversation title', { exact: false });
  for (const fontSize of [14, 18]) {
    await page.evaluate(
      (size) => document.documentElement.style.setProperty('--ui-font-size', `${size}px`),
      fontSize
    );
    const titleBox = await title.boundingBox();
    const pillBox = await row.locator(pill).boundingBox();
    const rowBox = await row.boundingBox();
    expect(pillBox!.x).toBeGreaterThan(titleBox!.x + titleBox!.width);
    expect(pillBox!.x + pillBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width);
  }
});

/* ⇧'s lucide artwork fills ~55% of its grid where ⌘'s fills 75%; the pill
   grows the artwork (the 11px box and 18px cap are unchanged), not the layout. */
test('binding pill draws ⇧ at the same ink as ⌘', async ({ page }) => {
  await page.addInitScript(() => {
    (window as { __LODY_PLATFORM__?: { os?: string } }).__LODY_PLATFORM__ = { os: 'darwin' };
  });
  await page.goto('/iframe.html?id=sidebar-shortcut-pills--pill-gallery&viewMode=story');
  const pill = page.locator('[data-sidebar-binding-pill="Mod+Shift+D"]');
  await expect(pill).toBeVisible({ timeout: 30_000 });
  await expect(pill.locator('svg')).toHaveCount(2);
  await expect(pill).toHaveText('D');
  const pillBox = await pill.boundingBox();
  const commandBox = await pill.locator('svg').nth(0).boundingBox();
  const shiftBox = await pill.locator('svg').nth(1).boundingBox();
  expect(pillBox?.height).toBe(18);
  expect(commandBox?.height).toBe(11);
  expect(shiftBox?.height).toBeCloseTo(14.85, 1);
  await expect(pill.locator('svg').nth(1)).toHaveAttribute('stroke-width', '1.5');
  await expect(pill.locator('svg').nth(0)).toHaveAttribute('stroke-width', '2');
});

const narrowWorkspaceStory =
  '/iframe.html?id=components-lodysidebar--narrow-three-column&viewMode=story';

for (const { name, userAgent, viewport } of [
  {
    name: 'iPhone Duo',
    userAgent: devices['iPhone 13 landscape'].userAgent,
    viewport: { width: 867, height: 669 },
  },
  {
    name: 'iPad',
    userAgent: devices['iPad Mini landscape'].userAgent,
    viewport: { width: 1024, height: 768 },
  },
]) {
  test.describe(`wide mobile workspace on ${name}`, () => {
    test.use({ userAgent, viewport, isMobile: true, hasTouch: true });

    test.beforeEach(async ({ page }) => {
      await page.goto(narrowWorkspaceStory);
    });

    test('touch drag gives the conversation more space and remembers the narrower width', async ({
      page,
      context,
      browserName,
    }) => {
      test.skip(browserName !== 'chromium', 'Touch drag uses Chromium input dispatch');
      const separator = page.getByRole('separator', { name: 'Resize navigation sidebar' });
      const chat = page.getByRole('region', { name: 'Conversation' });
      const simulator = page.getByRole('region', { name: 'iOS Simulator' });
      await expect(separator).toHaveAttribute('aria-valuenow', '300', { timeout: 15_000 });
      const chatWidth = (await chat.boundingBox())!.width;
      const seam = (await separator.boundingBox())!;
      const touch = { x: seam.x + seam.width / 2 + 18, y: seam.y + seam.height / 2 };
      const cdp = await context.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touch] });
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: touch.x - 160, y: touch.y }],
      });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });

      await expect(separator).toHaveAttribute('aria-valuenow', '180', { timeout: 15_000 });
      await expect
        .poll(async () => (await chat.boundingBox())!.width)
        .toBeGreaterThan(chatWidth + 40);
      await expect(simulator).toBeInViewport({ ratio: 1 });
      await page.reload();
      await expect(separator).toHaveAttribute('aria-valuenow', '180', { timeout: 15_000 });
    });

    test('focus and arrow keys resize the navigation sidebar', async ({ page }) => {
      const separator = page.getByRole('separator', { name: 'Resize navigation sidebar' });
      await separator.press('Home');
      await expect(separator).toHaveAttribute('aria-valuenow', '180');
      await separator.press('ArrowRight');
      await expect(separator).toHaveAttribute('aria-valuenow', '196');
      await expect(separator).toBeFocused();
    });
  });
}

test('wide mobile workspace supports an iPad using the desktop Safari user agent', async ({
  browser,
  baseURL,
}) => {
  const page = await browser.newPage({
    userAgent: devices['Desktop Safari'].userAgent,
    hasTouch: true,
    isMobile: true,
    baseURL,
    viewport: { width: 1024, height: 768 },
  });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
    });
    await page.goto(narrowWorkspaceStory);
    await expect(page.getByRole('separator', { name: 'Resize navigation sidebar' })).toBeVisible({
      timeout: 15_000,
    });
  } finally {
    await page.close();
  }
});

test('wide mobile workspace supports Android tablets', async ({ browser, baseURL }) => {
  const page = await browser.newPage({
    userAgent: devices['Galaxy Tab S4 landscape'].userAgent,
    hasTouch: true,
    isMobile: true,
    baseURL,
    viewport: { width: 1024, height: 768 },
  });
  try {
    await page.goto(narrowWorkspaceStory);
    const separator = page.getByRole('separator', { name: 'Resize navigation sidebar' });
    await expect(separator).toBeVisible({ timeout: 15_000 });
    await separator.press('Home');
    await expect(separator).toHaveAttribute('aria-valuenow', '180');
  } finally {
    await page.close();
  }
});

test('desktop workspace keeps the regular sidebar on a touchscreen', async ({
  browser,
  baseURL,
}) => {
  const page = await browser.newPage({
    userAgent: devices['Desktop Chrome'].userAgent,
    hasTouch: true,
    baseURL,
    viewport: { width: 867, height: 669 },
  });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Win32' });
      Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 });
      localStorage.setItem('lody-sidebar-last-width', '180');
    });
    await page.goto(narrowWorkspaceStory);
    const sash = page.locator('[data-sidebar-resize-handle]');
    await expect(sash).toBeVisible();
    await expect(page.getByRole('separator', { name: 'Resize navigation sidebar' })).toHaveCount(0);
    await expect
      .poll(() => sash.evaluate((element) => element.parentElement!.getBoundingClientRect().width))
      .toBe(240);
  } finally {
    await page.close();
  }
});

test('narrow mobile workspace uses its ordinary navigation', async ({ browser, baseURL }) => {
  const page = await browser.newPage({
    userAgent: devices['iPhone 13'].userAgent,
    hasTouch: true,
    isMobile: true,
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  try {
    await page.goto(narrowWorkspaceStory);
    await expect(page.locator('[data-sidebar-footer]')).toBeVisible();
    await expect(page.getByRole('separator', { name: 'Resize navigation sidebar' })).toHaveCount(0);
  } finally {
    await page.close();
  }
});

test('settings account avatars stay square and centred on the navigation row', async ({ page }) => {
  for (const theme of ['light', 'dark']) {
    for (const story of ['with-image', 'initials']) {
      await page.goto(
        `/iframe.html?id=settings-settingsaccountentry--${story}&viewMode=story&globals=theme:${theme}`
      );
      const row = page.getByRole('button', { name: 'Open account settings' });
      const avatar = row.locator('[data-size="medium"]');
      await expect(avatar).toBeVisible();
      if (story === 'with-image') await expect(avatar.locator('img')).toBeVisible();
      await page.evaluate(() => document.fonts.ready);

      for (const fontSize of [12, 14, 18]) {
        await page.evaluate((size) => {
          document.documentElement.style.setProperty('--ui-font-size', `${size}px`);
        }, fontSize);
        const face = await avatar.boundingBox();
        const label = await row.locator(':scope > span').last().boundingBox();
        const button = await row.boundingBox();
        const icon = await page
          .getByRole('button', { name: 'Preferences' })
          .locator('svg')
          .boundingBox();
        expect(face).not.toBeNull();
        expect(label).not.toBeNull();
        expect(button).not.toBeNull();
        expect(icon).not.toBeNull();
        expect(face!.width).toBe(24);
        expect(face!.height).toBe(24);
        expect(
          Math.abs(face!.y + face!.height / 2 - (button!.y + button!.height / 2))
        ).toBeLessThan(0.5);
        expect(Math.abs(face!.y + face!.height / 2 - (label!.y + label!.height / 2))).toBeLessThan(
          0.5
        );
        expect(Math.abs(face!.x + face!.width / 2 - (icon!.x + icon!.width / 2))).toBeLessThan(0.5);
        if (story === 'with-image') {
          const image = avatar.locator('img');
          expect(await image.boundingBox()).toEqual(face);
          await expect(image).toHaveCSS('object-fit', 'cover');
        }
      }
    }
  }
});

test('sidebar bottom floating update banner stays above sticky section headers', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 520 });
  await page.goto(
    '/iframe.html?id=components-lodysidebar--sticky-section-headers-with-update-banner&viewMode=story'
  );

  const restartButton = page.getByRole('button', { name: 'Update & Restart' });
  const laterButton = page.getByRole('button', { name: 'Later' });
  const viewport = page.locator('[data-scroll-area-viewport]').first();
  const secondSectionHeader = page.getByText('MacBook Pro', { exact: true });

  await expect(restartButton).toBeVisible();
  await expect(laterButton).toBeVisible();
  await expect(viewport).toBeVisible();
  await expect(secondSectionHeader).toBeVisible();

  // Scroll the sticky section header directly behind the update banner's action buttons.
  const restartBox = await restartButton.boundingBox();
  const headerBox = await secondSectionHeader.boundingBox();
  expect(restartBox).not.toBeNull();
  expect(headerBox).not.toBeNull();
  const deltaY = headerBox!.y + headerBox!.height / 2 - (restartBox!.y + restartBox!.height / 2);
  await viewport.evaluate((el, y) => {
    el.scrollTop += y;
  }, deltaY);

  const updatedRestartBox = await restartButton.boundingBox();
  const updatedLaterBox = await laterButton.boundingBox();
  const updatedHeaderBox = await secondSectionHeader.boundingBox();
  expect(updatedRestartBox).not.toBeNull();
  expect(updatedLaterBox).not.toBeNull();
  expect(updatedHeaderBox).not.toBeNull();
  expect(updatedHeaderBox!.y + updatedHeaderBox!.height).toBeGreaterThan(updatedRestartBox!.y);
  expect(updatedHeaderBox!.y).toBeLessThan(updatedRestartBox!.y + updatedRestartBox!.height);

  const restartHitInside = await restartButton.evaluate(
    (button, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return hit ? button.contains(hit) : false;
    },
    {
      x: updatedRestartBox!.x + updatedRestartBox!.width / 2,
      y: updatedRestartBox!.y + updatedRestartBox!.height / 2,
    }
  );

  const laterHitInside = await laterButton.evaluate(
    (button, point) => {
      const hit = document.elementFromPoint(point.x, point.y);
      return hit ? button.contains(hit) : false;
    },
    {
      x: updatedLaterBox!.x + updatedLaterBox!.width / 2,
      y: updatedLaterBox!.y + updatedLaterBox!.height / 2,
    }
  );

  expect(restartHitInside).toBe(true);
  expect(laterHitInside).toBe(true);

  // Scrolling past the section header still pins it at the top of the scroll viewport.
  const viewportBox = await viewport.boundingBox();
  expect(viewportBox).not.toBeNull();
  await viewport.evaluate(
    (el, y) => {
      el.scrollTop += y;
    },
    updatedHeaderBox!.y - viewportBox!.y + 120
  );
  const pinnedHeaderBox = await secondSectionHeader.boundingBox();
  expect(pinnedHeaderBox).not.toBeNull();
  expect(pinnedHeaderBox!.y).toBeGreaterThanOrEqual(viewportBox!.y - 1);
  expect(pinnedHeaderBox!.y).toBeLessThan(viewportBox!.y + 32);
});

test('sidebar overlay scrollbar stays above custom pin sections and sticky headers and remains draggable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 500 });
  await page.goto('/iframe.html?id=components-lodysidebar--sticky-pinned-sections&viewMode=story');

  const viewport = page.locator('[data-scroll-area-viewport]').first();
  await expect(viewport).toBeVisible();
  await expect(page.getByRole('button', { name: 'Lody Ops', exact: true })).toBeVisible();

  const viewportBox = (await viewport.boundingBox())!;
  expect(viewportBox).not.toBeNull();

  // Trigger user wheel scrolling so the overlay vertical scrollbar appears.
  await page.mouse.move(
    viewportBox.x + viewportBox.width / 2,
    viewportBox.y + viewportBox.height / 2
  );
  await page.mouse.wheel(0, 40);

  const scrollbar = page.locator('[data-orientation="vertical"]').first();
  await expect(scrollbar).toBeVisible();
  await expect
    .poll(() => scrollbar.evaluate((el) => getComputedStyle(el).pointerEvents))
    .toBe('auto');

  const hitResults = await page.evaluate(() => {
    const vp = document.querySelector<HTMLElement>('[data-scroll-area-viewport]')!;
    const root = vp.parentElement!;
    const sb = root.querySelector<HTMLElement>('[data-orientation="vertical"]')!;
    const thumb = sb.firstElementChild as HTMLElement;
    const thumbRect = thumb.getBoundingClientRect();
    const vpRect = vp.getBoundingClientRect();

    return Array.from(vp.querySelectorAll<HTMLElement>('div'))
      .filter((el) => getComputedStyle(el).position === 'sticky')
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          text: (el.textContent ?? '').trim(),
          rect,
        };
      })
      .filter(
        ({ rect }) =>
          rect.bottom > vpRect.top &&
          rect.top < vpRect.bottom &&
          rect.right > thumbRect.left &&
          rect.bottom > thumbRect.top &&
          rect.top < thumbRect.bottom
      )
      .map(({ text, rect }) => {
        const x = thumbRect.left + 0.5;
        const y = Math.min(
          vpRect.bottom - 2,
          Math.max(vpRect.top + 2, (rect.top + rect.bottom) / 2)
        );
        const hit = document.elementFromPoint(x, y);
        return {
          text,
          x,
          y,
          hitsScrollbar: hit ? sb.contains(hit) : false,
        };
      });
  });

  expect(hitResults.length).toBeGreaterThanOrEqual(2);
  for (const result of hitResults) {
    expect(
      result.hitsScrollbar,
      `expected scrollbar on top of sticky header "${result.text}"`
    ).toBe(true);
  }

  // Dragging from the left edge of the thumb that overlaps a sticky custom section header scrolls the list.
  const target = hitResults[0]!;
  await page.mouse.wheel(0, 1);
  const scrollBeforeDrag = await viewport.evaluate((el) => el.scrollTop);
  await page.mouse.move(target.x, target.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y + 80, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(scrollBeforeDrag + 20);

  // Sticky pinning still holds when scrolling past a custom section header.
  const lodyOpsButton = page.getByRole('button', { name: 'Lody Ops', exact: true });
  await viewport.evaluate((el) => {
    el.scrollTop = 140;
  });
  const pinnedBox = (await lodyOpsButton.boundingBox())!;
  expect(pinnedBox.y).toBeGreaterThanOrEqual(viewportBox.y - 1);
  expect(pinnedBox.y).toBeLessThan(viewportBox.y + 32);

  // Collapsing and expanding a custom pin section still toggles its rows.
  await viewport.evaluate((el) => {
    el.scrollTop = 0;
  });
  await expect(page.getByText('Cluster health review', { exact: true })).toBeVisible();
  await lodyOpsButton.click();
  await expect(page.getByText('Cluster health review', { exact: true })).toHaveCount(0);
  await lodyOpsButton.click();
  await expect(page.getByText('Cluster health review', { exact: true })).toBeVisible();
});

test('sidebar footer replaces Help with a blue update-ready button and shows Chinese hover tooltip', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 520 });
  await page.goto(
    '/iframe.html?id=components-sidebarfooter--update-ready&viewMode=story&globals=locale:zh_CN'
  );

  const updateButton = page.locator('[data-sidebar-update-ready]');
  await expect(updateButton).toBeVisible();
  await expect(updateButton).toHaveAttribute('aria-label', '重启并更新');
  await expect(page.locator('[data-sidebar-footer] button[aria-label]')).toHaveCount(3);
  await expect(page.locator('[data-sidebar-footer] button[aria-label="帮助"]')).toHaveCount(0);

  const settingsButton = page.locator('[data-sidebar-footer] button[aria-label="设置"]');
  const updateBox = await updateButton.boundingBox();
  const settingsBox = await settingsButton.boundingBox();
  expect(updateBox).not.toBeNull();
  expect(settingsBox).not.toBeNull();
  expect(updateBox!.width).toBe(28);
  expect(updateBox!.height).toBe(28);
  expect(
    Math.abs(updateBox!.y + updateBox!.height / 2 - (settingsBox!.y + settingsBox!.height / 2))
  ).toBeLessThan(0.5);

  const backgroundColor = await updateButton.evaluate((el) => getComputedStyle(el).backgroundColor);
  const channels = backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [];
  expect(channels.length).toBeGreaterThanOrEqual(3);
  expect(channels[2]!).toBeGreaterThan(channels[0]! + 60);
  expect(channels[2]!).toBeGreaterThan(channels[1]! + 40);

  await updateButton.hover();
  await expect(page.getByText('重启并更新', { exact: true })).toBeVisible();

  await page.goto(
    '/iframe.html?id=components-sidebarfooter--update-ready-restarting&viewMode=story&globals=locale:zh_CN'
  );
  const restartingButton = page.locator('[data-sidebar-update-ready]');
  await expect(restartingButton).toBeDisabled();
  await expect(restartingButton).toHaveAttribute('aria-busy', 'true');
  await expect(restartingButton.locator('[data-slot="spinner"]')).toBeVisible();
});

test('show more and show less rows match one-line session row height and title column across sidebar lists', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('/iframe.html?id=sidebar-row-end-slot--show-more-rows&viewMode=story');

  const sessionList = page.locator('[data-show-more-list="session-list"]');
  await expect(sessionList.locator('[data-sidebar-show-more]')).toBeVisible({ timeout: 30_000 });
  await sessionList.locator('[data-sidebar-show-more]').click();
  await expect(sessionList.locator('[data-sidebar-show-less]')).toBeVisible();

  const lists = [
    {
      name: 'updated',
      showMoreSelector: '[data-sidebar-updated-show-more]',
      showLessSelector: '[data-sidebar-updated-show-less]',
    },
    {
      name: 'session-list',
      showMoreSelector: '[data-sidebar-show-more]',
      showLessSelector: '[data-sidebar-show-less]',
    },
    {
      name: 'local-project',
      showMoreSelector: '[data-sidebar-show-more]',
      showLessSelector: '[data-sidebar-show-less]',
    },
  ] as const;

  for (const fontSize of [12, 14, 16, 18]) {
    await page.evaluate(
      (size) => document.documentElement.style.setProperty('--ui-font-size', `${size}px`),
      fontSize
    );
    for (const list of lists) {
      const measured = await page
        .locator(`[data-show-more-list="${list.name}"]`)
        .evaluate((container, selectors) => {
          const textLeft = (element: Element | null) => {
            if (!element) return null;
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode();
            while (node) {
              if (node.textContent && node.textContent.trim().length > 0) {
                const range = document.createRange();
                range.selectNodeContents(node);
                const rect = range.getClientRects()[0];
                if (rect) return rect.left;
              }
              node = walker.nextNode();
            }
            return element.getBoundingClientRect().left;
          };
          const row = container.querySelector('[data-sidebar-session-id]');
          const showMore = container.querySelector(selectors.showMoreSelector);
          const showLess = container.querySelector(selectors.showLessSelector);
          if (!row || !showMore || !showLess) return null;
          return {
            sessionRow: {
              height: row.getBoundingClientRect().height,
              titleLeft: textLeft(row),
            },
            showMore: {
              height: showMore.getBoundingClientRect().height,
              labelLeft: textLeft(showMore),
            },
            showLess: {
              height: showLess.getBoundingClientRect().height,
              labelLeft: textLeft(showLess),
            },
          };
        }, list);

      expect(measured, `${list.name} at ${fontSize}px`).not.toBeNull();
      const { sessionRow, showMore, showLess } = measured!;
      expect(sessionRow.titleLeft, `${list.name} titleLeft at ${fontSize}px`).not.toBeNull();
      expect(showMore.labelLeft, `${list.name} showMore labelLeft at ${fontSize}px`).not.toBeNull();
      expect(showLess.labelLeft, `${list.name} showLess labelLeft at ${fontSize}px`).not.toBeNull();
      expect(
        Math.abs(showMore.height - sessionRow.height),
        `${list.name} showMore height ${showMore.height} vs row ${sessionRow.height} at ${fontSize}px`
      ).toBeLessThan(0.5);
      expect(
        Math.abs(showLess.height - sessionRow.height),
        `${list.name} showLess height ${showLess.height} vs row ${sessionRow.height} at ${fontSize}px`
      ).toBeLessThan(0.5);
      expect(
        Math.abs(showMore.labelLeft! - sessionRow.titleLeft!),
        `${list.name} showMore labelLeft ${showMore.labelLeft} vs row ${sessionRow.titleLeft} at ${fontSize}px`
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs(showLess.labelLeft! - sessionRow.titleLeft!),
        `${list.name} showLess labelLeft ${showLess.labelLeft} vs row ${sessionRow.titleLeft} at ${fontSize}px`
      ).toBeLessThanOrEqual(1);
      if (fontSize === 14) {
        expect(
          Math.abs(sessionRow.height - 26),
          `${list.name} row height ${sessionRow.height} at 14px`
        ).toBeLessThan(0.5);
      }
    }
  }
});

test('desktop navigation keeps the rail and a borderless rounded frame when the list closes', async ({
  page,
}) => {
  test.setTimeout(90_000);
  for (const state of ['navigation-rail-on-mac-os', 'navigation-rail-collapsed-on-mac-os']) {
    await page.goto(`/iframe.html?id=components-lodysidebar--${state}&viewMode=story`);
    const rail = page.locator('[data-navigation-rail]');
    const frame = page.locator('[data-workspace-columns]');
    const pane = frame.locator('[data-workspace-card]');
    await expect(rail).toBeVisible({ timeout: 60_000 });
    await expect(rail).toHaveCSS('width', '66px');
    await expect(rail.getByRole('separator')).toHaveCount(0);
    const bot = rail.locator('[data-navigation-rail-item="bot"]');
    await expect(bot).toHaveCSS('width', '36px');
    await expect(bot).toHaveCSS('height', '36px');
    await expect(frame).toHaveCSS('box-shadow', 'none');
    await expect(frame).toHaveCSS('border-width', '0px');
    expect(await frame.evaluate((el) => getComputedStyle(el, '::after').content)).toBe('none');
    await expect(pane).toHaveCSS('border-radius', '0px');
    await expect(pane).toHaveCSS('box-shadow', 'none');
    const edge = await frame.boundingBox();
    const list = await rail.boundingBox();
    const content = await pane.boundingBox();
    expect(edge!.x).toBe(list!.x + list!.width);
    expect(edge!.y).toBe(list!.y + 5);
    expect(edge!.height).toBe(list!.height - 10);
    expect(content!.y).toBe(edge!.y);
    expect(content!.height).toBe(edge!.height);
    expect(content!.x > edge!.x).toBe(!state.includes('collapsed'));
    expect(
      await frame.evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius))
    ).toBeGreaterThan(0);
    const lights = page.locator('[data-story-window-button]');
    await expect(lights).toHaveCount(3);
    const firstAction = (await bot.boundingBox())!;
    expect(firstAction.y - list!.y).toBe(40);
    const sessions = await rail.locator('[data-navigation-rail-item="session"]').boundingBox();
    expect(sessions!.y - firstAction.y - firstAction.height).toBe(6);
    let lastEdge = list!.x;
    for (const light of await lights.all()) {
      const button = (await light.boundingBox())!;
      expect(button.y - list!.y).toBe(10);
      expect(button.x - lastEdge).toBe(lastEdge === list!.x ? 8 : 4);
      lastEdge = button.x + button.width;
    }
    expect(edge!.x - lastEdge).toBe(8);
    const toolbar = frame.locator('[data-rail-toolbar]');
    for (const [index, name] of ['Back', 'Forward', 'Toggle Sidebar'].entries()) {
      const control = toolbar.getByRole('button', { name, exact: true });
      const box = (await control.boundingBox())!;
      expect(box.x + box.width / 2).toBe(edge!.x + 22 + index * 30);
      expect(box.y + box.height / 2).toBe(edge!.y + 17);
    }
    if (!state.includes('collapsed')) {
      const listPanel = frame.locator('[data-rail-list="session"]');
      await expect(listPanel.getByRole('heading', { name: 'Sessions' })).toHaveCount(0);
      const newChat = listPanel.getByRole('button', { name: 'New chat', exact: true });
      await expect(newChat).toBeVisible();
      const newChatBox = (await newChat.boundingBox())!;
      expect(newChatBox.y).toBeGreaterThanOrEqual(edge!.y + 34);
      expect(newChatBox.height).toBeCloseTo(28, 0);
    }
    await pane.hover();
    await expect(toolbar.locator('[data-sidebar-toggle]')).toHaveCSS('opacity', '1');
    // A later drag region wins in Electron even if Chromium can click the button.
    const regions = await toolbar.locator('button').evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const frame = button.closest('[data-workspace-columns]')!;
        let region = 'none';
        for (const element of frame.querySelectorAll('*')) {
          const area = getComputedStyle(element).getPropertyValue('-webkit-app-region');
          if (area !== 'drag' && area !== 'no-drag') continue;
          const box = element.getBoundingClientRect();
          if (x >= box.left && x < box.right && y >= box.top && y < box.bottom) region = area;
        }
        return region;
      })
    );
    const collapsed = state.includes('collapsed');
    expect(regions).toEqual(Array(collapsed ? 3 : 4).fill('no-drag'));
    const create = toolbar.locator('[data-rail-create]');
    const menu = page.getByRole('menu');
    if (collapsed) {
      await expect(create).toHaveCount(0);
    } else {
      await create.click();
      await expect(menu.getByRole('menuitem')).toHaveCount(6);
      for (const name of [
        'Invite members',
        'New chat',
        'Connect folder',
        'Connect a GitHub repository',
        'Create Bot',
        'Add AI provider',
      ]) {
        await expect(menu.getByRole('menuitem', { name })).toBeVisible();
      }
      await page.keyboard.press('Escape');
    }
    await rail.locator('[data-navigation-rail-item="workspace"]').click();
    await expect(menu.getByRole('menuitemradio')).toHaveCount(3);
    await expect(menu.getByRole('menuitemradio', { checked: true })).toContainText(
      'Plus Plan · 3 members'
    );
    for (const name of ['Create workspace', 'Invite members', 'Archive', 'Settings']) {
      await expect(menu.getByRole('menuitem', { name })).toBeVisible();
    }
    await menu.getByRole('menuitemradio', { name: 'Acme Studio' }).click();
    await expect(rail.locator('[data-navigation-rail-item="workspace"]')).toHaveAccessibleName(
      'Acme Studio'
    );
  }
});
