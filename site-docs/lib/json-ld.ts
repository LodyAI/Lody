import { absolutePageUrl } from './site-url.mjs';

/** Follow the public navigation, not intermediate slug folders without an index. */
export function articleBreadcrumbs(
  section: string,
  sectionPath: string,
  title: string,
  path: string
) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: section, item: absolutePageUrl(sectionPath) },
      { '@type': 'ListItem', position: 2, name: title, item: absolutePageUrl(path) },
    ],
  };
}

export type FaqItem = {
  question: string;
  answer: string;
};

export function faqJsonLd(items: readonly FaqItem[]): Record<string, unknown> | undefined {
  if (items.length === 0) return undefined;
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer,
      },
    })),
  };
}
