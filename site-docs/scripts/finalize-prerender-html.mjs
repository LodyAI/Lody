import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { collectSitePaths, isSitemapPath, localePrefix, SITE_LOCALES } from './site-paths.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Keep in sync with `lib/module-preload.ts`. */
export function isCriticalModulePreloadHref(href) {
  return /(?:^|\/)(?:index|rolldown-runtime|react-dom|react|jsx-runtime|preload-helper)-[^/]+\.js(?:\?|$)/u.test(
    href
  );
}

/**
 * Vite / TanStack prerender injects `<link rel="modulepreload">` for every
 * statically discovered route chunk. That list is identical on the homepage
 * and every docs URL, so first paint competes with landing/pricing/blog JS
 * the visitor has not asked for.
 *
 * Keep only the hydration runtime. The entry `<script type="module">` still
 * loads; the browser fetches the current route through the module graph.
 * Client navigation keeps `defaultPreload: 'intent'`.
 */

export function stripNonCriticalModulePreload(html) {
  return html.replace(/<link\b[^>]*\brel=["']modulepreload["'][^>]*>/giu, (tag) => {
    const href = /(?:^|\s)href=["']([^"']+)["']/iu.exec(tag)?.[1] ?? '';
    return isCriticalModulePreloadHref(href) ? tag : '';
  });
}

export function isLandingDocument(html) {
  return html.includes('landing-hero__title');
}

export function isPricingDocument(html) {
  return /\bpricing-page\b/.test(html) || /\bpricing-hero\b/.test(html);
}

export function isLegalDocument(html) {
  return /\blegal-page\b/.test(html);
}

const PRICING_STYLESHEET = /(?:^|\/)pricing-[^/]+\.css(?:\?|$)/u;
const LEGAL_STYLESHEET = /(?:^|\/)legal-[^/]+\.css(?:\?|$)/u;

export function isPageOnlyStylesheetHref(href) {
  return PRICING_STYLESHEET.test(href) || LEGAL_STYLESHEET.test(href);
}

export function documentOwnsPageStylesheet(html, href) {
  if (PRICING_STYLESHEET.test(href)) return isPricingDocument(html);
  if (LEGAL_STYLESHEET.test(href)) return isLegalDocument(html);
  return false;
}

function stylesheetHref(tag) {
  return /(?:^|\s)href=["']([^"']+)["']/iu.exec(tag)?.[1] ?? '';
}

/**
 * Landing: start downloading shared styles after the first painted frame so
 * the inlined first-screen CSS can become LCP. That inlined sheet must already
 * match final hero/nav layout, background, and type — applying the bundle must
 * not restyle first-screen chrome.
 *
 * Docs and other pages: only unused leaked page-only sheets are deferred, and
 * they apply on load. A pricing or legal document keeps its own
 * `pricing-*.css` / `legal-*.css` render-blocking. `index-*.css` stays
 * render-blocking so reading chrome cannot FOUC.
 */
export function deferStylesheetTag(tag, { applyAfterPaint } = { applyAfterPaint: false }) {
  if (/data-lody-defer-css/iu.test(tag) || /media=["']print["']/iu.test(tag)) return tag;
  const stripped = tag.replace(/\smedia=["'][^"']*["']/iu, '');
  const deferred = applyAfterPaint
    ? stripped.replace(/\shref=/iu, ' data-lody-defer-css=')
    : stripped.replace(/<link\b/iu, '<link media="print" onload="this.media=\'all\'"');
  return `${deferred}<noscript>${tag}</noscript>`;
}

export function deferNonCriticalStylesheets(html) {
  const landing = isLandingDocument(html);
  return html.replace(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/giu, (tag) => {
    if (landing) return deferStylesheetTag(tag, { applyAfterPaint: true });
    const href = stylesheetHref(tag);
    if (isPageOnlyStylesheetHref(href) && !documentOwnsPageStylesheet(html, href)) {
      return deferStylesheetTag(tag, { applyAfterPaint: false });
    }
    return tag;
  });
}

// Inlined by the static build. The HTML already contains the landing layout and
// modulepreload fetches the entry in parallel. Let the browser paint before it
// discovers the rest of the module graph and downloads the full site CSS.
function startLanding(entry) {
  // The theme bootstrap has run. Start only the visible responsive picture
  // before hydration and the shared stylesheet compete for bandwidth.
  const theme = document.documentElement.classList.contains('light') ? 'light' : 'dark';
  const hero = document.querySelector(`.landing-screen picture[data-theme="${theme}"] img`);
  if (hero) hero.loading = 'eager';

  let observer;
  let started = false;
  function start() {
    if (started) return;
    started = true;
    clearTimeout(timer);
    observer?.disconnect();
    window.removeEventListener('pointerdown', start);
    window.removeEventListener('keydown', start);
    for (const link of document.querySelectorAll('link[data-lody-defer-css]')) {
      link.href = link.dataset.lodyDeferCss;
      link.removeAttribute('data-lody-defer-css');
    }
    if (!entry) return;
    if (!location.hash) {
      void import(entry);
    } else {
      const script = document.createElement('script');
      script.type = 'module';
      script.src = entry;
      document.querySelector('script[data-lody-apply-css]').replaceWith(script);
    }
  }

  // Paint notifications and animation frames can be suspended in background tabs.
  const timer = setTimeout(start, 250);
  // Deep links open directly on interactive sections. Start the normal module
  // immediately so it participates in the initial load, as on other pages.
  if (location.hash) return start();
  window.addEventListener('pointerdown', start, { passive: true });
  window.addEventListener('keydown', start);
  if (window.PerformanceObserver?.supportedEntryTypes?.includes('paint')) {
    observer = new PerformanceObserver((list) => {
      if (list.getEntriesByName('first-contentful-paint').length) requestAnimationFrame(start);
    });
    observer.observe({ type: 'paint', buffered: true });
  } else {
    requestAnimationFrame(() => requestAnimationFrame(start));
  }
}

export function injectApplyDeferredCssScript(html) {
  if (/data-lody-apply-css/u.test(html) || !/data-lody-defer-css/u.test(html)) return html;
  const script = (entry) =>
    `<script type="module" data-lody-apply-css>(${startLanding})(${JSON.stringify(entry)})</script>`;
  const moduleTag = /<script type="module" async="" src="(\/assets\/index-[\w-]+\.js)"><\/script>/u;
  // If the bundler changes its entry tag, leave it intact and still apply the CSS.
  if (!moduleTag.test(html)) return html.replace('</head>', () => script(null) + '</head>');
  return html.replace(moduleTag, (_, entry) => script(entry));
}

export function stripLandingImagePreloads(html) {
  if (!isLandingDocument(html)) return html;
  return html.replace(/<link\b[^>]*\brel=["']preload["'][^>]*>/giu, (tag) => {
    return /\bas=["']image["']/iu.test(tag) ? '' : tag;
  });
}

function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/\s*([{};,])\s*/gu, '$1')
    .trim();
}

export function injectLandingFirstPaintStyle(html, css) {
  if (!isLandingDocument(html) || /data-landing-first-paint/u.test(html)) return html;
  const compact = minifyCss(css);
  if (!compact) return html;
  const style = `<style data-landing-first-paint>${compact}</style>`;
  // Keep the encoding declaration within the first 1024 bytes and let mobile
  // browsers resolve the viewport before parsing the responsive styles.
  return html.replace(/<head\b[^>]*>(?:\s*<meta\b[^>]*>)*/iu, (head) => head + style);
}

export function finalizePrerenderHtml(html, landingCss = '') {
  let next = stripNonCriticalModulePreload(html);
  next = stripLandingImagePreloads(next);
  next = injectLandingFirstPaintStyle(next, landingCss);
  next = deferNonCriticalStylesheets(next);
  next = injectApplyDeferredCssScript(next);
  return next;
}

function walkHtmlFiles(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const next = path.join(dir, name);
    const info = statSync(next);
    if (info.isDirectory()) {
      walkHtmlFiles(next, files);
      continue;
    }
    if (name.endsWith('.html') && name !== '404.html') {
      files.push(next);
    }
  }
  return files;
}

export function finalizePrerenderHtmlTree(clientRoot) {
  const landingCss = ['site-nav.css', 'landing-first-paint.css', 'landing-home.css']
    .map((file) => readFileSync(path.join(packageRoot, 'app', file), 'utf8'))
    .join('\n');
  const files = walkHtmlFiles(clientRoot);
  for (const file of files) {
    const html = readFileSync(file, 'utf8');
    const next = finalizePrerenderHtml(html, landingCss);
    if (next !== html) {
      writeFileSync(file, next);
    }
  }
  return files.length;
}

/** Retired docs slugs that were consolidated into canonical pages (301 across all 8 locales). */
export const RETIRED_DOC_SLUG_REDIRECTS = [
  ['quota', 'usage-and-quota'],
  ['copy-md', 'session'],
  ['session-search', 'session'],
  ['session-tabs', 'session'],
  ['image-input', 'file-attachments'],
  ['image-output', 'file-attachments'],
  ['diff-comments', 'diff-viewer'],
  ['parallel-agents', 'workflow'],
  ['encrypted-workspaces', 'team'],
  ['encrypted-workspaces-ledger', 'team'],
  ['encrypted-workspaces-security-code', 'team'],
  ['cloud-machine', 'machines'],
  ['lody-agent', 'ai-providers'],
  ['cli-runtimes', 'ai-providers'],
];

export function retiredDocRedirects(locales = SITE_LOCALES) {
  return locales
    .flatMap((locale) => {
      const prefix = localePrefix(locale);
      return RETIRED_DOC_SLUG_REDIRECTS.flatMap(([from, to]) => [
        `${prefix}/docs/${from} ${prefix}/docs/${to}/ 301\n`,
        `${prefix}/docs/${from}/ ${prefix}/docs/${to}/ 301\n`,
        `${prefix}/docs/${from}.html ${prefix}/docs/${to}/ 301\n`,
      ]);
    })
    .join('');
}

// Old search results still link to .html. Only redirect known public pages.
export function legacyPageRedirects(paths) {
  return paths
    .filter((url) => url !== '/' && isSitemapPath(url))
    .map((url) => `${url}.html ${url}/ 301\n`)
    .join('');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const clientRoot = path.join(packageRoot, 'out', 'client');
  const count = finalizePrerenderHtmlTree(clientRoot);
  writeFileSync(
    path.join(clientRoot, '_redirects'),
    legacyPageRedirects(collectSitePaths(packageRoot)) + retiredDocRedirects()
  );
  console.log(`Finalized modulepreload on ${count} prerendered HTML files`);
}
