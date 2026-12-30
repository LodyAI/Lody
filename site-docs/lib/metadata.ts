import { absolutePageUrl, SITE_URL } from './site-url.mjs';
import type { SiteBcp47Locale } from '../src/site-pages/shared';

const DEFAULT_DESCRIPTION =
  'Lody is a workspace for running AI coding agents in parallel with isolated Git worktrees, live diff review, GitHub integration, and mobile access.';

const OG_LOCALE_BY_BCP47: Record<SiteBcp47Locale, string> = {
  'en-US': 'en_US',
  'zh-CN': 'zh_CN',
  'zh-Hant': 'zh_TW',
  ja: 'ja_JP',
  ko: 'ko_KR',
  es: 'es_ES',
  fr: 'fr_FR',
  ru: 'ru_RU',
};

const HREFLANG_BY_BCP47: Record<SiteBcp47Locale, string> = {
  'en-US': 'en',
  'zh-CN': 'zh-CN',
  'zh-Hant': 'zh-Hant',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  fr: 'fr',
  ru: 'ru',
};

/** Append `| Lody` to a document head title unless it is already branded. */
export function brandTitle(title: string, brand = 'Lody'): string {
  if (!title) return brand;
  if (title.toLowerCase().includes(brand.toLowerCase())) return title;
  if (/(?:\| Lody|– Lody|- Lody)$/u.test(title)) return title;
  return `${title} | ${brand}`;
}

type Alternate = {
  lang: SiteBcp47Locale;
  path: string;
};

type Robots = {
  index?: boolean;
  follow?: boolean;
};

export type SiteHead = {
  meta: Array<Record<string, string>>;
  links: Array<Record<string, string>>;
  /** Optional raw <script> tags (e.g. JSON-LD) for the document head. */
  scripts?: Array<{ type?: string; children?: string }>;
};

function robotsContent(robots: Robots | undefined): string | undefined {
  if (!robots) return 'max-image-preview:large';
  const directives = [];
  directives.push(robots.index === false ? 'noindex' : 'index');
  directives.push(robots.follow === false ? 'nofollow' : 'follow');
  return directives.join(', ');
}

export function pageHead(args: {
  title: string;
  description?: string;
  path: string;
  locale: SiteBcp47Locale;
  type?: 'website' | 'article';
  publishedTime?: string;
  modifiedTime?: string;
  image?: string;
  imageAlt?: string;
  alternates?: Alternate[];
  canonical?: boolean;
  robots?: Robots;
  /** Extra <link> tags appended after canonical/alternates (e.g. RSS feeds). */
  links?: Array<Record<string, string>>;
  /** Serialized JSON-LD object (placed in head as application/ld+json). */
  jsonLd?: Record<string, unknown> | readonly Record<string, unknown>[];
}): SiteHead {
  const description = args.description ?? DEFAULT_DESCRIPTION;
  const includeCanonical = args.canonical !== false;
  const canonical = includeCanonical ? absolutePageUrl(args.path) : undefined;
  const locale = args.locale === 'zh-Hant' ? 'zh-hant' : args.locale.split('-')[0];
  const image = new URL(args.image ?? `/landing/og-${locale}.jpg`, SITE_URL).toString();
  const robots = robotsContent(args.robots);
  const jsonLdNodes = args.jsonLd ? (Array.isArray(args.jsonLd) ? args.jsonLd : [args.jsonLd]) : [];

  return {
    meta: [
      { title: args.title },
      { name: 'description', content: description },
      ...(robots ? [{ name: 'robots', content: robots }] : []),
      { property: 'og:title', content: args.title },
      { property: 'og:description', content: description },
      ...(canonical ? [{ property: 'og:url', content: canonical }] : []),
      { property: 'og:site_name', content: 'Lody' },
      { property: 'og:locale', content: OG_LOCALE_BY_BCP47[args.locale] },
      { property: 'og:type', content: args.type ?? 'website' },
      { property: 'og:image', content: image },
      ...(args.imageAlt ? [{ property: 'og:image:alt', content: args.imageAlt }] : []),
      ...(args.publishedTime
        ? [{ property: 'article:published_time', content: args.publishedTime }]
        : []),
      ...(args.modifiedTime
        ? [{ property: 'article:modified_time', content: args.modifiedTime }]
        : []),
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: args.title },
      { name: 'twitter:description', content: description },
      { name: 'twitter:image', content: image },
      ...(args.imageAlt ? [{ name: 'twitter:image:alt', content: args.imageAlt }] : []),
    ],
    links: [
      ...(canonical ? [{ rel: 'canonical', href: canonical }] : []),
      ...(args.alternates ?? []).map((alternate) => ({
        rel: 'alternate',
        hrefLang: HREFLANG_BY_BCP47[alternate.lang],
        href: absolutePageUrl(alternate.path),
      })),
      ...(args.alternates && args.alternates.length > 0
        ? [
            {
              rel: 'alternate',
              hrefLang: 'x-default',
              href: absolutePageUrl(args.alternates[0]?.path ?? args.path),
            },
          ]
        : []),
      ...(args.links ?? []),
    ],
    // Keep a single script across hydration, even when a page has both FAQ and breadcrumbs.
    scripts: jsonLdNodes.length
      ? [
          {
            type: 'application/ld+json',
            children: JSON.stringify(
              jsonLdNodes.length === 1 ? jsonLdNodes[0] : jsonLdNodes
            ).replaceAll('<', '\\u003c'),
          },
        ]
      : [],
  };
}
