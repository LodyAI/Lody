#!/usr/bin/env node
/**
 * Deterministic SEO & AI-discoverability verification against built out/client HTML.
 * Checks link integrity, trailing-slash canonicalization, Article/ItemList/Organization
 * JSON-LD schemas, machine-readable freshness signals, H1/meta description presence,
 * and SERP title/description length budgets across all 8 locales.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientRoot = path.join(packageRoot, 'out', 'client');
const publicDir = path.join(packageRoot, 'public');

assert.ok(existsSync(clientRoot), `Missing built static output at ${clientRoot}. Run build first.`);

function walkHtml(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkHtml(full, out);
    else if (name.endsWith('.html')) out.push(full);
  }
  return out;
}

function decodeHtml(str) {
  return str
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#x27;|&#39;/gu, "'")
    .replace(/&nbsp;/gu, ' ')
    .replace(/&#(\d+);/gu, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/giu, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function fileToRoute(file) {
  const rel = path.relative(clientRoot, file).replace(/\\/gu, '/');
  if (rel === 'index.html') return '/';
  if (rel.endsWith('/index.html')) return `/${rel.slice(0, -'/index.html'.length)}/`;
  return `/${rel}`;
}

function parseRedirects() {
  const redirectsPath = path.join(clientRoot, '_redirects');
  const map = new Map();
  if (!existsSync(redirectsPath)) return map;
  for (const line of readFileSync(redirectsPath, 'utf8').split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const [from, to, code] = trimmed.split(/\s+/u);
    if (from && to) map.set(from, { to, code });
  }
  return map;
}

function flattenJsonLd(parsed) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (Array.isArray(node['@graph'])) {
      for (const item of node['@graph']) visit(item);
    }
    if (node['@type']) out.push(node);
  };
  visit(parsed);
  return out;
}

function getTypes(node) {
  if (!node || !node['@type']) return [];
  return Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
}

function hasItemListRecursive(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasItemListRecursive);
  if (getTypes(node).includes('ItemList')) return true;
  return Object.values(node).some((v) => v && typeof v === 'object' && hasItemListRecursive(v));
}

function checkTargetExists(pathname) {
  const stripped = pathname.replace(/^\/+/u, '');
  if (!stripped) return { exists: existsSync(path.join(clientRoot, 'index.html')), isDir: true };
  const exactPath = path.join(clientRoot, stripped);
  if (!existsSync(exactPath)) return { exists: false, isDir: false };
  const st = statSync(exactPath);
  if (st.isFile()) return { exists: true, isDir: false };
  return { exists: existsSync(path.join(exactPath, 'index.html')), isDir: true };
}

const redirects = parseRedirects();
const htmlFiles = walkHtml(clientRoot).sort();

const report = {
  totalHtml: htmlFiles.length,
  indexableHtml: 0,
  noindexHtml: 0,
  brokenLinks: [],
  redirectLinks: [],
  missingTrailingSlashLinks: [],
  unexpectedNofollowInternalLinks: [],
  intentionalLoginNofollowCount: 0,
  missingH1: [],
  emptyH1: [],
  missingDescription: [],
  titleTooLong: [],
  descTooLong: [],
  descTooShortLatin: [],
  blogPostsChecked: 0,
  blogPostsMissingArticleSchema: [],
  blogPostsMissingFields: [],
  blogPostsMissingFreshnessMeta: [],
  docsChecked: 0,
  docsMissingTechArticleDates: [],
  docsMissingFreshnessMeta: [],
  docsMissingTimeTag: [],
  categoriesChecked: 0,
  categoriesMissingItemList: [],
  homepagesChecked: 0,
  homepageSchemaIssues: [],
  sitemapTotalUrls: 0,
  sitemapMissingLastmod: 0,
};

for (const file of htmlFiles) {
  const route = fileToRoute(file);
  const html = readFileSync(file, 'utf8');
  const is404 = route === '/404.html' || /\/404\/$/u.test(route);
  const robotsMatch =
    html.match(/<meta\b[^>]*name=["']robots["'][^>]*content=["']([^"']*)["']/iu) ??
    html.match(/<meta\b[^>]*content=["']([^"']*)["'][^>]*name=["']robots["']/iu);
  const isNoindex = /noindex/iu.test(robotsMatch?.[1] ?? '') || is404;

  if (isNoindex) report.noindexHtml++;
  else report.indexableHtml++;

  for (const match of html.matchAll(/<a\b([^>]*)>/giu)) {
    const attrs = match[1];
    const hrefMatch = attrs.match(/\bhref=["']([^"']*)["']/iu);
    if (!hrefMatch) continue;
    const rawHref = decodeHtml(hrefMatch[1]).trim();
    if (
      !rawHref ||
      rawHref.startsWith('#') ||
      rawHref.startsWith('mailto:') ||
      rawHref.startsWith('tel:') ||
      rawHref.startsWith('javascript:')
    ) {
      continue;
    }

    let resolvedUrl;
    try {
      if (rawHref.startsWith('/') && !rawHref.startsWith('//')) {
        resolvedUrl = new URL(rawHref, 'https://lody.ai');
      } else if (rawHref.startsWith('https://lody.ai/') || rawHref === 'https://lody.ai') {
        resolvedUrl = new URL(rawHref);
      } else if (!/^[a-z][a-z0-9+.-]*:/iu.test(rawHref) && !rawHref.startsWith('//')) {
        resolvedUrl = new URL(rawHref, `https://lody.ai${route}`);
      }
    } catch {
      continue;
    }

    if (!resolvedUrl) continue;

    const pathname = resolvedUrl.pathname;
    const rel = attrs.match(/\brel=["']([^"']*)["']/iu)?.[1] ?? '';

    if (/\bnofollow\b/iu.test(rel)) {
      if (pathname === '/login' || pathname.startsWith('/login/')) {
        report.intentionalLoginNofollowCount++;
      } else {
        report.unexpectedNofollowInternalLinks.push({ from: route, href: rawHref, rel });
      }
    }

    if (pathname === '/login' || pathname.startsWith('/login/')) continue;

    if (redirects.has(pathname)) {
      report.redirectLinks.push({ from: route, href: rawHref, to: redirects.get(pathname).to });
      continue;
    }

    const target = checkTargetExists(pathname);
    if (!target.exists) {
      report.brokenLinks.push({ from: route, href: rawHref, pathname });
    } else if (target.isDir && !pathname.endsWith('/')) {
      report.missingTrailingSlashLinks.push({ from: route, href: rawHref, pathname });
    }
  }

  if (isNoindex) continue;

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/iu);
  const title = titleMatch ? decodeHtml(titleMatch[1]).trim() : '';
  if (title.length > 60) report.titleTooLong.push({ route, len: title.length, title });

  const descMatch =
    html.match(/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/iu) ??
    html.match(/<meta\b[^>]*content=["']([^"']*)["'][^>]*name=["']description["']/iu);
  const desc = descMatch ? decodeHtml(descMatch[1]).trim() : '';
  const locale = /^\/(zh-hant|zh|ja|ko|es|fr|ru)\//u.exec(route)?.[1] ?? 'en';
  if (!desc) {
    report.missingDescription.push({ route });
  } else {
    if (desc.length > 160) report.descTooLong.push({ route, len: desc.length, desc });
    if (!['zh', 'zh-hant', 'ja', 'ko'].includes(locale) && desc.length < 70) {
      report.descTooShortLatin.push({ route, len: desc.length, desc });
    }
  }

  const h1Matches = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/giu)];
  if (h1Matches.length === 0) {
    report.missingH1.push({ route });
  } else {
    const h1Text = decodeHtml(h1Matches[0][1].replace(/<[^>]+>/gu, '')).trim();
    if (!h1Text) report.emptyH1.push({ route });
  }

  const jsonLdScripts = [
    ...html.matchAll(
      /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu
    ),
  ];
  const jsonLdNodes = [];
  for (const m of jsonLdScripts) {
    jsonLdNodes.push(...flattenJsonLd(JSON.parse(m[1])));
  }

  const hasPublishedMeta = /<meta\b[^>]*property=["']article:published_time["']/iu.test(html);
  const hasModifiedMeta = /<meta\b[^>]*property=["']article:modified_time["']/iu.test(html);
  const hasTimeTag = /<time\b[^>]*datetime=/iu.test(html);

  const isBlogIndex = /^\/(?:(?:zh-hant|zh|ja|ko|es|fr|ru)\/)?blog\/$/u.test(route);
  const isGuidesIndex = /^\/(?:(?:zh-hant|zh|ja|ko|es|fr|ru)\/)?blog\/guides\/$/u.test(route);
  const isBlogPost =
    /^\/(?:(?:zh-hant|zh|ja|ko|es|fr|ru)\/)?blog\/.+$/u.test(route) && !isGuidesIndex;
  const isDocsPage = /^\/(?:(?:zh-hant|zh|ja|ko|es|fr|ru)\/)?docs\/.*$/u.test(route);
  const isHomePage = /^\/(?:(?:zh-hant|zh|ja|ko|es|fr|ru)\/)?$/u.test(route);

  if (isBlogIndex || isGuidesIndex) {
    report.categoriesChecked++;
    if (!hasItemListRecursive(jsonLdNodes)) {
      report.categoriesMissingItemList.push({ route, types: jsonLdNodes.flatMap(getTypes) });
    }
  }

  if (isBlogPost) {
    report.blogPostsChecked++;
    const articleNode = jsonLdNodes.find((n) =>
      getTypes(n).some((t) => ['Article', 'BlogPosting', 'NewsArticle', 'TechArticle'].includes(t))
    );
    if (!articleNode) {
      report.blogPostsMissingArticleSchema.push({ route });
    } else {
      const required = [
        'headline',
        'description',
        'image',
        'datePublished',
        'dateModified',
        'author',
        'publisher',
        'mainEntityOfPage',
      ];
      const missing = required.filter((field) => !articleNode[field]);
      if (missing.length > 0) report.blogPostsMissingFields.push({ route, missing });
    }
    if (!hasPublishedMeta || !hasModifiedMeta || !hasTimeTag) {
      report.blogPostsMissingFreshnessMeta.push({
        route,
        hasPublishedMeta,
        hasModifiedMeta,
        hasTimeTag,
      });
    }
  }

  if (isDocsPage) {
    report.docsChecked++;
    const techNode = jsonLdNodes.find((n) => getTypes(n).includes('TechArticle'));
    if (!techNode?.datePublished || !techNode?.dateModified) {
      report.docsMissingTechArticleDates.push({
        route,
        datePublished: techNode?.datePublished,
        dateModified: techNode?.dateModified,
      });
    }
    if (!hasPublishedMeta || !hasModifiedMeta) {
      report.docsMissingFreshnessMeta.push({ route, hasPublishedMeta, hasModifiedMeta });
    }
    if (!hasTimeTag) {
      report.docsMissingTimeTag.push({ route });
    }
  }

  if (isHomePage) {
    report.homepagesChecked++;
    const org = jsonLdNodes.find((n) => getTypes(n).includes('Organization'));
    const app = jsonLdNodes.find((n) => getTypes(n).includes('SoftwareApplication'));
    const issues = [];
    if (!org) issues.push('missing Organization');
    else {
      if (!Array.isArray(org.alternateName) || !org.alternateName.includes('Lody AI')) {
        issues.push('org missing alternateName');
      }
      if (!org.disambiguatingDescription) issues.push('org missing disambiguatingDescription');
      if (
        !Array.isArray(org.sameAs) ||
        !org.sameAs.includes('https://agentclientprotocol.com/clients')
      ) {
        issues.push('org sameAs missing agentclientprotocol.com/clients');
      }
    }
    if (!app) issues.push('missing SoftwareApplication');
    else {
      if (!app.codeRepository) issues.push('app missing codeRepository');
      if (!app.license) issues.push('app missing license');
    }
    if (issues.length > 0) report.homepageSchemaIssues.push({ route, issues });
  }
}

for (const name of readdirSync(publicDir)) {
  if (!/^sitemap-[a-z-]+\.xml$/u.test(name)) continue;
  const xml = readFileSync(path.join(publicDir, name), 'utf8');
  for (const match of xml.matchAll(/<url>([\s\S]*?)<\/url>/gu)) {
    report.sitemapTotalUrls++;
    if (!/<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/u.test(match[1])) {
      report.sitemapMissingLastmod++;
    }
  }
}

console.log(
  JSON.stringify(
    {
      totalHtml: report.totalHtml,
      indexableHtml: report.indexableHtml,
      noindexHtml: report.noindexHtml,
      brokenLinks: report.brokenLinks.length,
      redirectLinks: report.redirectLinks.length,
      missingTrailingSlashLinks: report.missingTrailingSlashLinks.length,
      unexpectedNofollowInternalLinks: report.unexpectedNofollowInternalLinks.length,
      intentionalLoginNofollowCount: report.intentionalLoginNofollowCount,
      missingH1: report.missingH1.length,
      emptyH1: report.emptyH1.length,
      missingDescription: report.missingDescription.length,
      titleTooLong: report.titleTooLong.length,
      descTooLong: report.descTooLong.length,
      descTooShortLatin: report.descTooShortLatin.length,
      blogPostsChecked: report.blogPostsChecked,
      blogPostsMissingArticleSchema: report.blogPostsMissingArticleSchema.length,
      blogPostsMissingFields: report.blogPostsMissingFields.length,
      blogPostsMissingFreshnessMeta: report.blogPostsMissingFreshnessMeta.length,
      docsChecked: report.docsChecked,
      docsMissingTechArticleDates: report.docsMissingTechArticleDates.length,
      docsMissingFreshnessMeta: report.docsMissingFreshnessMeta.length,
      docsMissingTimeTag: report.docsMissingTimeTag.length,
      categoriesChecked: report.categoriesChecked,
      categoriesMissingItemList: report.categoriesMissingItemList.length,
      homepagesChecked: report.homepagesChecked,
      homepageSchemaIssues: report.homepageSchemaIssues.length,
      sitemapTotalUrls: report.sitemapTotalUrls,
      sitemapMissingLastmod: report.sitemapMissingLastmod,
    },
    null,
    2
  )
);

assert.deepEqual(report.brokenLinks, [], 'Found broken internal links');
assert.deepEqual(report.redirectLinks, [], 'Found internal links targeting redirects');
assert.deepEqual(
  report.missingTrailingSlashLinks,
  [],
  'Found internal links missing trailing slashes to directory routes'
);
assert.deepEqual(
  report.unexpectedNofollowInternalLinks,
  [],
  'Found unexpected rel="nofollow" on non-login internal links'
);
assert.deepEqual(report.missingH1, [], 'Found indexable pages missing <h1>');
assert.deepEqual(report.emptyH1, [], 'Found indexable pages with empty <h1>');
assert.deepEqual(report.missingDescription, [], 'Found indexable pages missing meta description');
assert.deepEqual(report.titleTooLong, [], 'Found indexable pages with <title> > 60 chars');
assert.deepEqual(report.descTooLong, [], 'Found indexable pages with meta description > 160 chars');
assert.deepEqual(
  report.descTooShortLatin,
  [],
  'Found Latin-locale indexable pages with meta description < 70 chars'
);
assert.equal(report.blogPostsChecked, 72, 'Expected all 72 blog/guide pages across 8 locales');
assert.deepEqual(report.blogPostsMissingArticleSchema, [], 'Blog posts missing Article schema');
assert.deepEqual(report.blogPostsMissingFields, [], 'Blog posts missing required JSON-LD fields');
assert.deepEqual(
  report.blogPostsMissingFreshnessMeta,
  [],
  'Blog posts missing freshness meta or <time>'
);
assert.equal(report.docsChecked, 376, 'Expected all 376 docs pages across 8 locales');
assert.deepEqual(
  report.docsMissingTechArticleDates,
  [],
  'Docs pages missing TechArticle datePublished/dateModified'
);
assert.deepEqual(report.docsMissingFreshnessMeta, [], 'Docs pages missing article:*_time meta');
assert.deepEqual(report.docsMissingTimeTag, [], 'Docs pages missing <time datetime> tag');
assert.equal(report.categoriesChecked, 16, 'Expected 16 /blog/ and /blog/guides/ category pages');
assert.deepEqual(report.categoriesMissingItemList, [], 'Category pages missing ItemList schema');
assert.equal(report.homepagesChecked, 8, 'Expected 8 localized homepages');
assert.deepEqual(
  report.homepageSchemaIssues,
  [],
  'Homepage Organization/SoftwareApplication issues'
);
assert.equal(report.sitemapMissingLastmod, 0, 'Sitemap URLs missing <lastmod>');

console.log('ALL SEO & AI-DISCOVERABILITY ASSERTIONS PASSED.');
