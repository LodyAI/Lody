#!/usr/bin/env node
/**
 * Captures the landing product screenshots from the app's Storybook story
 * `Product/Landing Showcase › Workspace` (production components, localized
 * synthetic content) for every site locale in light and dark, and writes AVIF
 * and WebP at the stage's 1x and 2x widths into `public/landing/showcase/`.
 *
 * Start Storybook first (`pnpm --filter @lody/components storybook`), then run
 * `pnpm --filter @lody/site-docs capture:showcase`. Pass `--storybook <url>` for
 * another origin, `--locale <site-locale>` / `--theme <light|dark>` to limit.
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import {
  SHOWCASE_ASPECT,
  SHOWCASE_LOCALES,
  SHOWCASE_THEMES,
  SHOWCASE_WIDTHS,
} from '../lib/landing-showcase.ts';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outDir = path.join(root, 'public/landing/showcase');
const STORY_ID = 'product-landing-showcase--workspace';
const VIEWPORT = SHOWCASE_ASPECT;

const { values } = parseArgs({
  options: {
    storybook: { type: 'string', default: 'http://127.0.0.1:6006' },
    locale: { type: 'string', multiple: true },
    theme: { type: 'string', multiple: true },
  },
});

const locales = Object.entries(SHOWCASE_LOCALES).filter(
  ([site]) => !values.locale || values.locale.includes(site)
);
const themes = SHOWCASE_THEMES.filter((theme) => !values.theme || values.theme.includes(theme));
const maxWidth = Math.max(...SHOWCASE_WIDTHS);

await mkdir(outDir, { recursive: true });
const browser = await chromium.launch();
try {
  for (const theme of themes) {
    for (const [siteLocale, storybookLocale] of locales) {
      const page = await browser.newPage({
        viewport: VIEWPORT,
        deviceScaleFactor: maxWidth / VIEWPORT.width,
        colorScheme: theme,
      });
      const url = `${values.storybook}/iframe.html?id=${STORY_ID}&viewMode=story&globals=locale:${storybookLocale};theme:${theme}`;
      await page.goto(url, { waitUntil: 'load', timeout: 180_000 });
      await page
        .locator('[data-session-relation-card]')
        .first()
        .waitFor({ state: 'visible', timeout: 180_000 });
      // Localized bundles, avatars and fonts settle after the first render.
      await page.waitForFunction(
        () =>
          document.fonts.status === 'loaded' &&
          [...document.images].every((image) => image.complete && image.naturalWidth > 0),
        undefined,
        { timeout: 60_000 }
      );
      await page.mouse.move(VIEWPORT.width - 1, VIEWPORT.height - 1);
      await page.waitForTimeout(1_500);
      const png = await page.screenshot({ type: 'png' });
      await page.close();
      for (const width of SHOWCASE_WIDTHS) {
        const base = path.join(outDir, `${siteLocale}-${theme}-${width}`);
        const resized = sharp(png).resize({ width });
        await resized.clone().avif({ quality: 55, effort: 6 }).toFile(`${base}.avif`);
        await resized.clone().webp({ quality: 78, effort: 6 }).toFile(`${base}.webp`);
      }
      console.log(`captured ${siteLocale} ${theme}`);
    }
  }
} finally {
  await browser.close();
}
