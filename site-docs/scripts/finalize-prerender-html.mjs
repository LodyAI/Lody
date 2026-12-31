import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isCriticalModulePreloadHref } from '../lib/module-preload.ts';
import { bindWaterControls } from '../lib/water-controls.ts';
import { collectSitePaths, isSitemapPath, localePrefix, SITE_LOCALES } from './site-paths.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export { isCriticalModulePreloadHref };

export function stripNonCriticalModulePreload(html) {
  // These pages have only the runtime and one small, matched route module.
  // Fetch them together to avoid another round trip after parsing the entry.
  // Let the browser choose the visible hero before starting those requests.
  const landing = isLandingDocument(html);
  if (isPricingDocument(html)) return html;
  return html.replace(/<link\b[^>]*\brel=["']modulepreload["'][^>]*>/giu, (tag) => {
    if (landing) return `<template data-lody-module>${tag}</template>`;
    const href = /(?:^|\s)href=["']([^"']+)["']/iu.exec(tag)?.[1] ?? '';
    return isCriticalModulePreloadHref(href) ? tag : '';
  });
}

export function isLandingDocument(html) {
  return /<h1\b[^>]*\blanding-hero__title\b/u.test(html);
}

export function isPricingDocument(html) {
  return /<main\b[^>]*\bpricing-page\b/u.test(html);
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
 * Documents with a self-contained first paint can download styles after it.
 * Other pages keep shared and own styles blocking to avoid unstyled content.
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
  const afterPaint =
    html.includes('data-landing-first-paint') || html.includes('data-pricing-first-paint');
  return html.replace(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/giu, (tag) => {
    if (afterPaint) return deferStylesheetTag(tag, { applyAfterPaint: true });
    const href = stylesheetHref(tag);
    if (isPageOnlyStylesheetHref(href) && !documentOwnsPageStylesheet(html, href)) {
      return deferStylesheetTag(tag, { applyAfterPaint: false });
    }
    return tag;
  });
}

// Inlined by the static build. Give the hero a head start on slow connections.
// Pricing has no hero and can preload its modules during HTML parsing.
function startMarketingPage(entry) {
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
    for (const template of document.querySelectorAll('template[data-lody-module]')) {
      template.replaceWith(template.content);
    }
    for (const link of document.querySelectorAll('link[data-lody-defer-css]')) {
      link.href = link.dataset.lodyDeferCss;
      link.removeAttribute('data-lody-defer-css');
    }
    if (!entry) return;
    if (!location.hash) {
      void import(entry).catch((error) => {
        console.error('Keeping the static page because the client entry failed.', error);
      });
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
  if (/data-lody-apply-css/u.test(html) || !/data-lody-(?:defer-css|module)/u.test(html))
    return html;
  const water = isLandingDocument(html)
    ? `(${bindWaterControls})(document.querySelector('.landing-water'));`
    : '';
  const script = (entry) =>
    `<script type="module" data-lody-apply-css>(${startMarketingPage})(${JSON.stringify(entry)});${water}</script>`;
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
  // Compact declarations while keeping descendant selectors and calc() spacing.
  return css
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/\s*([{};,])\s*/gu, '$1')
    .replace(/([{;][\w-]+): /gu, '$1:')
    .replaceAll(';}', '}')
    .trim();
}

function injectFirstPaintStyle(html, css, page) {
  if (html.includes(`data-${page}-first-paint`)) return html;
  const compact = minifyCss(css);
  if (!compact) return html;
  const style = `<style data-${page}-first-paint>${compact}</style>`;
  // Keep the encoding declaration within the first 1024 bytes and let mobile
  // browsers resolve the viewport before parsing the responsive styles.
  return html.replace(/<head\b[^>]*>(?:\s*<meta\b[^>]*>)*/iu, (head) => head + style);
}

export function injectLandingFirstPaintStyle(html, css) {
  return isLandingDocument(html) ? injectFirstPaintStyle(html, css, 'landing') : html;
}

export function finalizePrerenderHtml(html, landingCss = '', pricingCss = '') {
  let next = stripNonCriticalModulePreload(html);
  next = stripLandingImagePreloads(next);
  if (isPricingDocument(next)) next = injectFirstPaintStyle(next, pricingCss, 'pricing');
  else next = injectLandingFirstPaintStyle(next, landingCss);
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
  const css = (file) => readFileSync(path.join(packageRoot, 'app', file), 'utf8');
  const shared = ['site-nav.css', 'landing.css', 'landing-first-paint.css'].map(css).join('\n');
  const landingCss = [shared, css('landing-home.css')].join('\n');
  const pricingCss = [shared, css('marketing-shell.css'), css('pricing.css')].join('\n');
  const files = walkHtmlFiles(clientRoot);
  for (const file of files) {
    const html = readFileSync(file, 'utf8');
    const next = finalizePrerenderHtml(html, landingCss, pricingCss);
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
