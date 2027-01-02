import { expect, test } from '@playwright/test';

test('plays an authorized WebM on a narrow mobile surface', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/iframe.html?id=sessions-sessionfilebinarypreview--webm-video&viewMode=story');
  const video = page.getByLabel('Video preview');
  await expect(video).toBeVisible();
  await video.evaluate(async (element: HTMLVideoElement) => {
    await element.play();
    await new Promise<void>((resolve, reject) => {
      if (element.currentTime > 0) return resolve();
      element.addEventListener('timeupdate', () => resolve(), { once: true });
      element.addEventListener('error', () => reject(new Error('WebM decode failed')), {
        once: true,
      });
    });
    element.pause();
  });
  expect(await video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(
    0
  );
  expect(await video.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBe(160);
  expect(await video.evaluate((element: HTMLVideoElement) => element.playsInline)).toBe(true);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  ).toBeLessThanOrEqual(1);
  await page.screenshot({ path: testInfo.outputPath('mobile-video-preview.png') });
});

test('keeps file actions when media decoding fails', async ({ page }) => {
  await page.goto(
    '/iframe.html?id=sessions-sessionfilebinarypreview--unsupported-video&viewMode=story'
  );
  await expect(page.getByText('Video unavailable')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share file…', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy file path', exact: true })).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
});

test('plays, pauses, and seeks a video attachment in the right sidebar via custom controls', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 960, height: 720 });
  await page.goto('/iframe.html?id=ai-sessionfilepreviewpanel--side-panel-video&viewMode=story');

  const video = page.getByLabel('Video preview');
  await expect(video).toBeVisible();
  expect(await video.evaluate((el: HTMLVideoElement) => el.controls)).toBe(false);

  await expect
    .poll(async () => video.evaluate((el: HTMLVideoElement) => el.readyState))
    .toBeGreaterThanOrEqual(1);
  const duration = await video.evaluate((el: HTMLVideoElement) => el.duration);
  expect(duration).toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect
    .poll(async () => video.evaluate((el: HTMLVideoElement) => el.currentTime))
    .toBeGreaterThan(0);

  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
  expect(await video.evaluate((el: HTMLVideoElement) => el.paused)).toBe(true);

  const targetTime = Number((duration * 0.5).toFixed(2));
  const scrubber = page.getByRole('slider', { name: 'Seek', exact: true });
  await expect(scrubber).toBeEnabled();
  await scrubber.fill(String(targetTime));
  await expect
    .poll(async () => video.evaluate((el: HTMLVideoElement) => el.currentTime))
    .toBeGreaterThanOrEqual(targetTime * 0.7);

  await expect(page.getByRole('button', { name: 'Download', exact: true })).toBeVisible();

  const speedButton = page.getByRole('button', { name: 'Playback speed: 1×', exact: true });
  await expect(speedButton).toBeVisible();
  expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(1);

  await speedButton.click();
  for (const label of ['0.5×', '0.75×', '1×', '1.25×', '1.5×', '2×']) {
    await expect(page.getByRole('menuitemradio', { name: label, exact: true })).toBeVisible();
  }
  await page.getByRole('menuitemradio', { name: '0.5×', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Playback speed: 0.5×', exact: true })
  ).toBeVisible();
  expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(0.5);

  await scrubber.fill('0');
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForTimeout(450);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const slowDelta = await video.evaluate((el: HTMLVideoElement) => el.currentTime);

  await page.getByRole('button', { name: 'Playback speed: 0.5×', exact: true }).click();
  await page.getByRole('menuitemradio', { name: '2×', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Playback speed: 2×', exact: true })).toBeVisible();
  expect(await video.evaluate((el: HTMLVideoElement) => el.playbackRate)).toBe(2);

  await scrubber.fill('0');
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForTimeout(450);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const fastDelta = await video.evaluate((el: HTMLVideoElement) => el.currentTime);

  expect(fastDelta).toBeGreaterThan(slowDelta * 2);

  await scrubber.fill(String(targetTime));
  await expect
    .poll(async () => video.evaluate((el: HTMLVideoElement) => el.currentTime))
    .toBeGreaterThanOrEqual(targetTime * 0.7);

  await page.screenshot({ path: testInfo.outputPath('desktop-sidebar-video-player.png') });
});

test('pins video controls to the bottom of SessionFileContentView without vertical scrolling', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await page.goto('/iframe.html?id=sessions-sessionfilebinarypreview--video-file-panel&viewMode=story');

  const player = page.getByTestId('video-player');
  const video = page.getByLabel('Video preview');
  const playButton = page.getByRole('button', { name: 'Play', exact: true });
  const scrubber = page.getByRole('slider', { name: 'Seek', exact: true });

  await expect(player).toBeVisible();
  await expect(video).toBeVisible();
  await expect(playButton).toBeVisible();
  await expect
    .poll(async () => video.evaluate((el: HTMLVideoElement) => el.readyState))
    .toBeGreaterThanOrEqual(1);

  const metrics = await page.evaluate(() => {
    const playerEl = document.querySelector<HTMLElement>('[data-testid="video-player"]');
    const videoEl = document.querySelector<HTMLVideoElement>('video');
    const playEl = document.querySelector<HTMLElement>('button[aria-label="Play"]');
    const scrubberEl = document.querySelector<HTMLElement>('input[aria-label="Seek"]');
    const panelEl = playerEl?.parentElement?.parentElement;
    if (!playerEl || !videoEl || !playEl || !scrubberEl || !panelEl) return null;
    const panelRect = panelEl.getBoundingClientRect();
    const playerRect = playerEl.getBoundingClientRect();
    const videoRect = videoEl.getBoundingClientRect();
    const playRect = playEl.getBoundingClientRect();
    const scrubberRect = scrubberEl.getBoundingClientRect();
    return {
      hasScrollAreaViewport: document.querySelector('[data-scroll-area-viewport]') !== null,
      panelScrollOverflow: panelEl.scrollHeight - panelEl.clientHeight,
      playerScrollOverflow: playerEl.scrollHeight - playerEl.clientHeight,
      panelHeight: panelRect.height,
      panelBottom: panelRect.bottom,
      playerBottom: playerRect.bottom,
      videoBottom: videoRect.bottom,
      scrubberTop: scrubberRect.top,
      playBottom: playRect.bottom,
    };
  });

  expect(metrics).not.toBeNull();
  expect(metrics!.hasScrollAreaViewport).toBe(false);
  expect(metrics!.panelScrollOverflow).toBeLessThanOrEqual(1);
  expect(metrics!.playerScrollOverflow).toBeLessThanOrEqual(1);
  // 16:9 video in a 720x300 panel would expand to 405px tall if unconstrained.
  expect(metrics!.panelHeight).toBeLessThanOrEqual(301);
  expect(metrics!.videoBottom).toBeLessThanOrEqual(metrics!.scrubberTop + 1);
  expect(metrics!.playBottom).toBeLessThanOrEqual(metrics!.panelBottom + 1);
  expect(metrics!.playerBottom).toBeLessThanOrEqual(metrics!.panelBottom + 1);

  await expect(scrubber).toBeInViewport();
  await expect(playButton).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('file-viewer-pinned-video-controls.png') });
});

test('plays large audio only on demand and seeks past the first 5 MiB', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/iframe.html?id=sessions-sessionfilebinarypreview--wav-audio&viewMode=story');
  const audio = page.getByLabel('recording.wav');
  await expect(audio).toBeVisible();
  await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.duration)).toBe(32);
  expect(await audio.evaluate((el: HTMLAudioElement) => el.paused)).toBe(true);
  await audio.evaluate(async (el: HTMLAudioElement) => {
    el.currentTime = 30;
    await el.play();
  });
  await expect
    .poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime))
    .toBeGreaterThan(30);
});
