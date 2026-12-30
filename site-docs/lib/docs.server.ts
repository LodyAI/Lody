import { localizeSitePath, type DocsRouteData, type SiteLocale } from '@site/src/site-pages/shared';
import { notFound } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server.edge';
import { docsFaqForPath, faqJsonLd } from './docs-faq';
import { docsSearchTitle } from './docs-search-titles.server';
import { pageLastmod, pagePublished } from './page-lastmod.generated';
import { pageHref } from './site-url.mjs';
import { docsSources } from './source';

function slugFromSplat(splat: string | undefined): string[] | undefined {
  const segments = splat?.split('/').filter((segment) => segment.length > 0) ?? [];
  return segments.length > 0 ? segments : undefined;
}

function docsPath(locale: SiteLocale, slug?: string[]) {
  const enPath = slug && slug.length > 0 ? `/docs/${slug.join('/')}` : '/docs';
  return pageHref(localizeSitePath(enPath, locale));
}

export function canonicalizePageTreeUrls<T>(node: T): T {
  if (!node || typeof node !== 'object') return node;
  const record = node as Record<string, unknown>;
  const next: Record<string, unknown> = { ...record };
  if (typeof next.url === 'string' && next.url.startsWith('/')) {
    next.url = pageHref(next.url);
  }
  if (next.index && typeof next.index === 'object') {
    next.index = canonicalizePageTreeUrls(next.index);
  }
  if (next.fallback && typeof next.fallback === 'object') {
    next.fallback = canonicalizePageTreeUrls(next.fallback);
  }
  if (Array.isArray(next.children)) {
    next.children = next.children.map((child) => canonicalizePageTreeUrls(child));
  }
  return next as T;
}

export async function loadDocsRouteData(
  locale: SiteLocale,
  splat: string | undefined
): Promise<DocsRouteData> {
  const slug = slugFromSplat(splat);
  const source = docsSources[locale];
  const page = source.getPage(slug);
  if (!page) throw notFound();

  const path = docsPath(locale, slug);
  const normalizedPath = path.replace(/\/+$/u, '') || '/';
  const dateModified = pageLastmod[normalizedPath];
  const datePublished = pagePublished[normalizedPath] ?? dateModified;
  return {
    title: page.data.title,
    searchTitle: docsSearchTitle(locale, slug?.join('/')),
    description: page.data.description,
    path,
    datePublished,
    dateModified,
    faqJsonLd: faqJsonLd(docsFaqForPath(path)),
    docPath: page.path,
    // Evaluate this once during prerender. No registry of filenames to keep in sync.
    hasPreviews: /<[A-Z]\w*Preview\b/u.test(await page.data.getText('raw')),
    pageTree: await source.serializePageTree(canonicalizePageTreeUrls(source.getPageTree())),
    toc: page.data.toc.map((item) => ({
      ...item,
      title: renderToString(item.title),
    })),
    slug,
  };
}
