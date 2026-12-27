import { preloadArticle } from '@site/components/article-content';
import { articleBreadcrumbs } from '@site/lib/json-ld';
import { brandTitle, pageHead, type SiteHead } from '@site/lib/metadata';
import { pageLastmod } from '@site/lib/page-lastmod.generated';
import { absolutePageUrl, absoluteSiteUrl } from '@site/lib/site-url.mjs';
import { lazyRouteComponent } from '@tanstack/react-router';
import {
  buildLocaleAlternates,
  localeCode,
  localizeSitePath,
  switchSiteLocalePath,
  type DocsRouteData,
  type SiteLocale,
} from './shared';

const docsLabels: Record<SiteLocale, string> = {
  en: 'Lody Docs',
  zh: 'Lody 文档',
  'zh-hant': 'Lody 文件',
  ja: 'Lody ドキュメント',
  ko: 'Lody 문서',
  es: 'Documentación de Lody',
  fr: 'Documentation Lody',
  ru: 'Документация Lody',
};

export function docsHead(locale: SiteLocale, data: DocsRouteData): SiteHead {
  const enPath = switchSiteLocalePath(data.path, 'en');
  const docsIndexPath = localizeSitePath('/docs', locale);
  const pageUrl = absolutePageUrl(data.path);
  const normalizedPath = data.path.replace(/\/+$/u, '') || '/';
  const dateModified = pageLastmod[normalizedPath];
  const markdownHref =
    locale === 'en'
      ? absoluteSiteUrl(data.slug?.length ? `/docs/${data.slug.join('/')}.md` : '/docs/index.md')
      : undefined;
  const breadcrumbs = data.slug?.length
    ? articleBreadcrumbs(docsLabels[locale], docsIndexPath, data.title, data.path)
    : articleBreadcrumbs('Lody', localizeSitePath('/', locale), docsLabels[locale], docsIndexPath);
  const techArticle = {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: data.title,
    ...(data.description ? { description: data.description } : {}),
    ...(dateModified ? { dateModified } : {}),
    url: pageUrl,
    mainEntityOfPage: pageUrl,
    inLanguage: localeCode(locale),
    author: {
      '@type': 'Organization',
      name: 'Lody',
      url: absolutePageUrl('/'),
    },
    publisher: {
      '@type': 'Organization',
      name: 'Lody',
      url: absolutePageUrl('/'),
    },
  };

  return pageHead({
    title: brandTitle(data.searchTitle ?? data.title),
    description: data.description,
    path: data.path,
    locale: localeCode(locale),
    alternates: buildLocaleAlternates(enPath),
    ...(markdownHref
      ? { links: [{ rel: 'alternate', type: 'text/markdown', href: markdownHref }] }
      : {}),
    jsonLd: [breadcrumbs, techArticle, ...(data.faqJsonLd ? [data.faqJsonLd] : [])],
  });
}

export const DocsRoutePage = lazyRouteComponent(
  () => import('@site/components/docs-page'),
  'DocsRoutePage'
);

export async function preloadDocsContent(locale: SiteLocale, data: DocsRouteData) {
  // Both the layout and the article must be ready before the router restores anchors.
  await Promise.all([
    DocsRoutePage.preload?.(),
    preloadArticle('docs', locale, data.docPath, data.hasPreviews),
  ]);
}
