import { preloadArticle } from '@site/components/article-content';
import { brandTitle, pageHead, type SiteHead } from '@site/lib/metadata';
import { lazyRouteComponent } from '@tanstack/react-router';
import {
  buildLocaleAlternates,
  localeCode,
  switchSiteLocalePath,
  type DocsRouteData,
  type SiteLocale,
} from './shared';

export function docsHead(locale: SiteLocale, data: DocsRouteData): SiteHead {
  const enPath = switchSiteLocalePath(data.path, 'en');

  return pageHead({
    title: brandTitle(data.title),
    description: data.description,
    path: data.path,
    locale: localeCode(locale),
    alternates: buildLocaleAlternates(enPath),
    jsonLd: data.faqJsonLd,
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
