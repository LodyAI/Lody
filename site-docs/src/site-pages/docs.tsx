import { preloadArticle } from '@site/components/article-content';
import { articleBreadcrumbs } from '@site/lib/json-ld';
import { brandTitle, pageHead, type SiteHead } from '@site/lib/metadata';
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

  return pageHead({
    title: brandTitle(data.searchTitle ?? data.title),
    description: data.description,
    path: data.path,
    locale: localeCode(locale),
    alternates: buildLocaleAlternates(enPath),
    jsonLd: [
      ...(data.slug?.length
        ? [
            articleBreadcrumbs(
              docsLabels[locale],
              localizeSitePath('/docs', locale),
              data.title,
              data.path
            ),
          ]
        : []),
      ...(data.faqJsonLd ? [data.faqJsonLd] : []),
    ],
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
