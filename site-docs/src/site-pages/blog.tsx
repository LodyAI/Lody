import { BlogIndexPage, BlogPostPage, blogCopy } from '@site/components/blog';
import { isBlogGuide, type BlogEntry, type BlogLocale } from '@site/lib/blog';
import { brandTitle, pageHead } from '@site/lib/metadata';
import type { SiteHead } from '@site/lib/metadata';
import { buildLocaleAlternates, localeCode, localizeSitePath, SITE_LOCALES } from './shared';
import { SITE_URL, absolutePageUrl, absoluteSiteUrl } from '@site/lib/site-url.mjs';
import { articleBreadcrumbs } from '@site/lib/json-ld';
import guideStyle from '@site/app/blog-guide.css?url';

const indexCopy: Record<
  BlogLocale,
  {
    title: string;
    description: string;
    guideTitle: string;
    guideDescription: string;
    feedTitle: string;
    feedPath: string;
    path: string;
  }
> = {
  en: {
    title: 'Blog — AI Coding Agent Workflows & Engineering',
    description:
      'Engineering guides, product updates, and team workflows for running Claude Code, Codex, and ACP AI coding agents in parallel with Lody.',
    guideTitle: 'Guides for Claude Code, Codex, and Antigravity',
    guideDescription:
      'Switch between Claude Code, Codex, and Antigravity in one workspace, connect multiple computers, or share a Claude Code session with a teammate.',
    feedTitle: 'Lody Blog',
    feedPath: '/rss.xml',
    path: '/blog',
  },
  zh: {
    title: '博客 — AI 编程 Agent 工程实践与团队协作',
    description:
      '来自 Lody 团队的 AI 编程 Agent 工程实践、Claude Code / Codex 并行协作指南与产品发布故事。',
    guideTitle: '编程 Agent 使用指南',
    guideDescription: '了解如何与同事共享 Claude Code 会话，让对方在原有上下文里接着工作。',
    feedTitle: 'Lody 博客',
    feedPath: '/rss-zh.xml',
    path: '/zh/blog',
  },
  'zh-hant': {
    title: '部落格 — AI 程式設計 Agent 工程實踐與團隊協作',
    description:
      '來自 Lody 團隊的 AI 程式設計 Agent 工程實踐、Claude Code / Codex 並行協作指南與產品發布故事。',
    guideTitle: '程式開發 Agent 使用指南',
    guideDescription: '瞭解如何與同事分享 Claude Code 工作階段，讓對方接續原本的工作。',
    feedTitle: 'Lody 部落格',
    feedPath: '/rss-zh-hant.xml',
    path: '/zh-hant/blog',
  },
  ja: {
    title: 'ブログ — AI コーディングエージェント活用と開発ノート',
    description:
      'Lody チームによる Claude Code・Codex 並列開発ワークフロー、エンジニアリングノート、製品アップデートの記事一覧。',
    guideTitle: 'コーディングエージェントの使い方',
    guideDescription:
      'Claude Code のセッションをチームメンバーに共有し、作業をそのまま引き継ぐ方法を紹介します。',
    feedTitle: 'Lody ブログ',
    feedPath: '/rss-ja.xml',
    path: '/ja/blog',
  },
  ko: {
    title: '블로그 — AI 코딩 에이전트 워크플로와 엔지니어링',
    description:
      'Lody 팀의 Claude Code·Codex 병렬 개발 워크플로, 엔지니어링 노트, 제품 출시 소식을 확인하세요.',
    guideTitle: '코딩 에이전트 사용 가이드',
    guideDescription: '팀원과 Claude Code 세션을 공유하고 작업을 이어가는 방법을 알아보세요.',
    feedTitle: 'Lody 블로그',
    feedPath: '/rss-ko.xml',
    path: '/ko/blog',
  },
  es: {
    title: 'Blog — Flujos de agentes de código IA e ingeniería',
    description:
      'Guías prácticas, notas de ingeniería y lanzamientos del equipo de Lody sobre Claude Code, Codex y agentes de código IA en paralelo.',
    guideTitle: 'Guías de agentes de programación',
    guideDescription:
      'Aprende a compartir una sesión de Claude Code para que otra persona de tu equipo pueda continuar el trabajo.',
    feedTitle: 'Blog de Lody',
    feedPath: '/rss-es.xml',
    path: '/es/blog',
  },
  fr: {
    title: 'Blog — Agents de code IA et ingénierie produit',
    description:
      'Guides pratiques, notes d’ingénierie et annonces produit de l’équipe Lody autour de Claude Code, Codex et des agents de code IA en parallèle.',
    guideTitle: 'Guides des agents de programmation',
    guideDescription:
      'Découvrez comment partager une session Claude Code pour permettre à un collègue de reprendre votre travail.',
    feedTitle: 'Blog Lody',
    feedPath: '/rss-fr.xml',
    path: '/fr/blog',
  },
  ru: {
    title: 'Блог — Рабочие процессы ИИ-агентов и инженерия',
    description:
      'Практические руководства, инженерные заметки и анонсы команды Lody о параллельной работе с Claude Code, Codex и ACP ИИ-агентами.',
    guideTitle: 'Руководства по работе с ИИ-агентами для программирования',
    guideDescription:
      'Узнайте, как поделиться сеансом Claude Code, чтобы коллега мог продолжить вашу работу.',
    feedTitle: 'Блог Lody',
    feedPath: '/rss-ru.xml',
    path: '/ru/blog',
  },
};

const blogIndexAlternates = buildLocaleAlternates('/blog');
const guidesPath = '/blog/guides';
const blogGuidesAlternates = buildLocaleAlternates(guidesPath);

function feedLink(locale: BlogLocale) {
  return {
    rel: 'alternate',
    type: 'application/rss+xml',
    title: indexCopy[locale].feedTitle,
    href: absoluteSiteUrl(indexCopy[locale].feedPath),
  };
}

function allFeedLinks(activeLocale: BlogLocale) {
  return [
    feedLink(activeLocale),
    ...SITE_LOCALES.filter((candidate) => candidate !== activeLocale).map(feedLink),
  ];
}

export function blogIndexHead(locale: BlogLocale, entries: BlogEntry[] = []): SiteHead {
  const text = indexCopy[locale];

  return pageHead({
    title: brandTitle(text.title),
    description: text.description,
    path: text.path,
    locale: localeCode(locale),
    alternates: blogIndexAlternates,
    links: allFeedLinks(locale),
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'Blog',
      name: text.feedTitle,
      description: text.description,
      url: absolutePageUrl(text.path),
      inLanguage: localeCode(locale),
      blogPost: entries.map((entry) => ({
        '@type': 'BlogPosting',
        headline: entry.title,
        url: absolutePageUrl(entry.url),
        ...(entry.date ? { datePublished: entry.date } : {}),
        ...(entry.description ? { description: entry.description } : {}),
      })),
    },
  });
}

export function BlogIndexRoutePage({
  entries,
  locale,
}: {
  entries: BlogEntry[];
  locale: BlogLocale;
}) {
  return <BlogIndexPage entries={entries} locale={locale} />;
}

export function blogGuidesHead(locale: BlogLocale, entries: BlogEntry[] = []): SiteHead {
  const text = indexCopy[locale];
  const path = localizeSitePath(guidesPath, locale);
  return pageHead({
    title: brandTitle(text.guideTitle),
    description: text.guideDescription,
    path,
    locale: localeCode(locale),
    alternates: blogGuidesAlternates,
    links: allFeedLinks(locale),
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'CollectionPage',
      name: text.guideTitle,
      inLanguage: localeCode(locale),
      url: absolutePageUrl(path),
      mainEntity: {
        '@type': 'ItemList',
        itemListElement: entries.map(({ title, url }, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: title,
          url: absolutePageUrl(url),
        })),
      },
    },
  });
}

export function BlogGuidesPage({ entries, locale }: { entries: BlogEntry[]; locale: BlogLocale }) {
  return <BlogIndexPage locale={locale} entries={entries} guides />;
}

export function blogPostHead(locale: BlogLocale, data: BlogEntry): SiteHead {
  const guide = isBlogGuide(data);
  const translations = data.translations ?? SITE_LOCALES;
  const alternates = translations.map((lang) => ({
    lang: localeCode(lang),
    path: localizeSitePath(`/blog/${data.slug}`, lang),
  }));
  return pageHead({
    title: brandTitle(data.title),
    description: data.description,
    path: data.url,
    locale: localeCode(locale),
    type: 'article',
    publishedTime: data.date,
    image: data.image,
    imageAlt: data.imageAlt,
    alternates: alternates.length > 1 ? alternates : undefined,
    links: guide
      ? [...allFeedLinks(locale), { rel: 'stylesheet', href: guideStyle }]
      : allFeedLinks(locale),
    jsonLd: [
      guide
        ? articleBreadcrumbs(
            blogCopy[locale].guides,
            localizeSitePath(guidesPath, locale),
            data.title,
            data.url
          )
        : articleBreadcrumbs(
            indexCopy[locale].feedTitle,
            indexCopy[locale].path,
            data.title,
            data.url
          ),
      {
        '@context': 'https://schema.org',
        '@type': 'BlogPosting',
        headline: data.title,
        url: absolutePageUrl(data.url),
        mainEntityOfPage: absolutePageUrl(data.url),
        inLanguage: localeCode(locale),
        ...(data.description ? { description: data.description } : {}),
        ...(data.date ? { datePublished: data.date } : {}),
        ...(data.image ? { image: absoluteSiteUrl(data.image) } : {}),
        ...(data.tag ? { articleSection: data.tag } : {}),
        author: {
          '@type':
            !data.author || data.authorLink === absolutePageUrl('/') ? 'Organization' : 'Person',
          name: data.author ?? 'Lody',
          ...(data.authorLink ? { url: data.authorLink } : {}),
        },
        publisher: {
          '@type': 'Organization',
          name: 'Lody',
          url: SITE_URL,
        },
      },
    ],
  });
}

export function BlogPostRoutePage({
  locale,
  entry,
  previous,
  next,
}: {
  locale: BlogLocale;
  entry: BlogEntry;
  previous?: BlogEntry;
  next?: BlogEntry;
}) {
  return <BlogPostPage entry={entry} locale={locale} next={next} previous={previous} />;
}
