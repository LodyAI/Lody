import { preloadArticle } from '@site/components/article-content';
import { articleBreadcrumbs } from '@site/lib/json-ld';
import { brandTitle, pageHead, type SiteHead } from '@site/lib/metadata';
import { pageLastmod, pagePublished } from '@site/lib/page-lastmod.generated';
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
  const homeUrl = absolutePageUrl('/');
  const pageUrl = absolutePageUrl(data.path);
  const normalizedPath = data.path.replace(/\/+$/u, '') || '/';
  const dateModified = data.dateModified ?? pageLastmod[normalizedPath];
  const datePublished = data.datePublished ?? pagePublished[normalizedPath] ?? dateModified;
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
    image: absoluteSiteUrl(`/landing/og-${locale}.jpg`),
    ...(datePublished ? { datePublished } : {}),
    ...(dateModified ? { dateModified } : {}),
    url: pageUrl,
    mainEntityOfPage: pageUrl,
    inLanguage: localeCode(locale),
    author: {
      '@type': 'Organization',
      '@id': `${homeUrl}#organization`,
      name: 'Lody',
      url: homeUrl,
    },
    publisher: {
      '@type': 'Organization',
      '@id': `${homeUrl}#organization`,
      name: 'Lody',
      url: homeUrl,
      logo: {
        '@type': 'ImageObject',
        url: absoluteSiteUrl('/_docs-assets/logo-180.png'),
      },
    },
  };

  return pageHead({
    title: brandTitle(data.searchTitle ?? data.title),
    description: data.description,
    path: data.path,
    locale: localeCode(locale),
    type: 'article',
    publishedTime: datePublished,
    modifiedTime: dateModified,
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
