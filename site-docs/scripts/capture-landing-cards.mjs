// Manual refresh only. Keep the actual homepage type, water, logo and device captures.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { localePrefix, SITE_LOCALES } from './site-paths.mjs';
import { createStaticHost } from './static-host.mjs';

const site = fileURLToPath(new URL('../', import.meta.url));
const host = createStaticHost({ root: path.join(site, 'out/client'), port: 0 });
const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL ?? 'chromium' });
try {
  const server = await host.listen();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const context = await browser.newContext({
    viewport: { width: 1200, height: 630 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  });
  // Use the static water poster. Client hydration and analytics aren't needed.
  await context.route('**/*', (route) => {
    const request = route.request();
    return request.resourceType() !== 'script' && new URL(request.url()).origin === origin
      ? route.continue()
      : route.abort();
  });

  for (const locale of SITE_LOCALES) {
    const page = await context.newPage();
    const response = await page.goto(`${origin}${localePrefix(locale)}/`);
    assert.ok(response?.ok(), `Build the site before capturing ${locale}`);
    await page.addStyleTag({
      content: `
      .landing-home .site-nav, .landing-story, .landing-hero__lead,
      .landing-downloads, .landing-promo-banner { display: none !important }
      .landing-home .landing-hero__intro { padding: 49px 20px 33px }
      .landing-hero .landing-ribbon { height: 790px; opacity: 1; mask-image: none }
      .landing-hero .site-nav__brand {
        display: flex; align-items: center; justify-content: center; gap: 11px;
        font-size: 40px; letter-spacing: -.035em; font-weight: 650; line-height: 1;
      }
      .landing-hero .site-nav__brand img { width: 49px; height: 49px }
      .landing-home .landing-hero__title {
        font-size: 69px; margin: 25px auto 0; letter-spacing: -.034em; line-height: 1.055;
      }
      .landing-home:is([data-locale^='zh'],[data-locale='ko'],[data-locale='ja']) .landing-hero__title {
        font-size: 64px; line-height: 1.16;
      }
      .landing-home .landing-workspace { width: 1030px }
      .landing-home .landing-window { width: 91% }
      .landing-home .landing-handset { width: 19%; top: 14px }
    `,
    });
    const rows = await page.evaluate(async () => {
      document
        .querySelector('.landing-hero__intro')
        .prepend(document.querySelector('.site-nav__brand'));
      const title = document.querySelector('h1');
      const images = [...document.querySelectorAll('.landing-hero img')].filter(
        (img) => img.offsetWidth
      );
      const phone = new Image();
      phone.src = getComputedStyle(
        document.querySelector('.landing-handset')
      ).backgroundImage.match(/url\("(.+?)"\)/u)[1];
      await Promise.all([
        document.fonts.ready,
        phone.decode(),
        ...images.map((img) => img.decode()),
      ]);
      return Math.round(title.offsetHeight / parseFloat(getComputedStyle(title).lineHeight));
    });
    assert.equal(rows, 2, `Check title wrapping for ${locale}`);
    await page.screenshot({
      path: path.join(site, 'public/landing', `og-${locale}.jpg`),
      quality: 88,
      animations: 'disabled',
    });
    await page.close();
  }
} finally {
  await browser.close();
  await host.close();
}
