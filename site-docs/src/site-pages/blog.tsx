import { BlogIndexPage, BlogPostPage, blogCopy } from '@site/components/blog';
import { isBlogGuide, type BlogEntry, type BlogLocale } from '@site/lib/blog';
import { brandTitle, pageHead } from '@site/lib/metadata';
import type { SiteHead } from '@site/lib/metadata';
import { pageLastmod, pagePublished } from '@site/lib/page-lastmod.generated';
import { buildLocaleAlternates, localeCode, localizeSitePath, SITE_LOCALES } from './shared';
import { absolutePageUrl, absoluteSiteUrl } from '@site/lib/site-url.mjs';
import { articleBreadcrumbs } from '@site/lib/json-ld';
import guideStyle from '@site/app/blog-guide.css?url';

const GUIDE_VIDEO_BY_SLUG: Record<
  string,
  { contentUrl: string; thumbnailUrl: string; duration: string }
> = {
  'guides/switch-claude-code-codex-antigravity': {
    contentUrl: 'https://media.lody.ai/guides/c6a6a3e33b22/switch-agents.mp4',
    thumbnailUrl: '/_docs-assets/switch-agents/conversation.webp',
    duration: 'PT27S',
  },
  'guides/how-to-orchestrate-any-coding-agent-in-lody': {
    contentUrl: 'https://media.lody.ai/guides/11157068382a/orchestrate-agents.mp4',
    thumbnailUrl: '/_docs-assets/helium/children.webp',
    duration: 'PT14S',
  },
};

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
    guideTitle: 'Claude Code、Codex 与 Antigravity 使用指南',
    guideDescription:
      '在同一个工作区里切换 Claude Code、Codex 与 Antigravity，连接多台电脑，或与同事共享 Claude Code 会话。',
    feedTitle: 'Lody 博客',
    feedPath: '/rss-zh.xml',
    path: '/zh/blog',
  },
  'zh-hant': {
    title: '部落格 — AI 程式設計 Agent 工程實踐與團隊協作',
    description:
      '來自 Lody 團隊的 AI 程式設計 Agent 工程實踐、Claude Code / Codex 並行協作指南與產品發布故事。',
    guideTitle: 'Claude Code、Codex 與 Antigravity 使用指南',
    guideDescription:
      '在同一個工作區中切換 Claude Code、Codex 與 Antigravity，連線多台電腦，或與同事分享 Claude Code 工作階段。',
    feedTitle: 'Lody 部落格',
    feedPath: '/rss-zh-hant.xml',
    path: '/zh-hant/blog',
  },
  ja: {
    title: 'ブログ — AI コーディングエージェント活用と開発ノート',
    description:
      'Lody チームによる Claude Code・Codex 並列開発ワークフロー、エンジニアリングノート、製品アップデートの記事一覧。',
    guideTitle: 'Claude Code・Codex・Antigravity 活用ガイド',
    guideDescription:
      '1 つのワークスペースで Claude Code、Codex、Antigravity を切り替え、複数台のコンピューターを接続し、Claude Code セッションをチームメイトと共有する方法を紹介します。',
    feedTitle: 'Lody ブログ',
    feedPath: '/rss-ja.xml',
    path: '/ja/blog',
  },
  ko: {
    title: '블로그 — AI 코딩 에이전트 워크플로와 엔지니어링',
    description:
      'Lody 팀의 Claude Code·Codex 병렬 개발 워크플로, 엔지니어링 노트, 제품 출시 소식을 확인하세요.',
    guideTitle: 'Claude Code, Codex, Antigravity 사용 가이드',
    guideDescription:
      '하나의 워크스페이스에서 Claude Code, Codex, Antigravity를 전환하고, 여러 컴퓨터를 연결하며, 팀원과 Claude Code 세션을 공유하는 방법을 알아보세요.',
    feedTitle: 'Lody 블로그',
    feedPath: '/rss-ko.xml',
    path: '/ko/blog',
  },
  es: {
    title: 'Blog — Flujos de agentes de código IA e ingeniería',
    description:
      'Guías prácticas, notas de ingeniería y lanzamientos del equipo de Lody sobre Claude Code, Codex y agentes de código IA en paralelo.',
    guideTitle: 'Guías para Claude Code, Codex y Antigravity',
    guideDescription:
      'Cambia entre Claude Code, Codex y Antigravity en un solo espacio de trabajo, conecta varios equipos o comparte una sesión de Claude Code con un compañero.',
    feedTitle: 'Blog de Lody',
    feedPath: '/rss-es.xml',
    path: '/es/blog',
  },
  fr: {
    title: 'Blog — Agents de code IA et ingénierie produit',
    description:
      'Guides pratiques, notes d’ingénierie et annonces produit de l’équipe Lody autour de Claude Code, Codex et des agents de code IA en parallèle.',
    guideTitle: 'Guides pour Claude Code, Codex et Antigravity',
    guideDescription:
      'Passez de Claude Code à Codex ou Antigravity dans un seul espace, connectez plusieurs machines ou partagez une session Claude Code en équipe.',
    feedTitle: 'Blog Lody',
    feedPath: '/rss-fr.xml',
    path: '/fr/blog',
  },
  ru: {
    title: 'Блог — Рабочие процессы ИИ-агентов и инженерия',
    description:
      'Практические руководства, инженерные заметки и анонсы команды Lody о параллельной работе с Claude Code, Codex и ACP ИИ-агентами.',
    guideTitle: 'Руководства по Claude Code, Codex и Antigravity',
    guideDescription:
      'Переключайтесь между Claude Code, Codex и Antigravity в одном пространстве, подключайте несколько компьютеров и делитесь сессиями.',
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

function latestIsoDate(dates: Array<string | undefined>): string | undefined {
  let latest: string | undefined;
  for (const candidate of dates) {
    if (!candidate) continue;
    if (!latest || candidate > latest) latest = candidate;
  }
  return latest;
}

export function blogIndexHead(locale: BlogLocale, entries: BlogEntry[] = []): SiteHead {
  const text = indexCopy[locale];
  const indexUrl = absolutePageUrl(text.path);

  return pageHead({
    title: brandTitle(text.title),
    description: text.description,
    path: text.path,
    locale: localeCode(locale),
    alternates: blogIndexAlternates,
    links: allFeedLinks(locale),
    jsonLd: [
      {
        '@context': 'https://schema.org',
        '@type': 'Blog',
        name: text.feedTitle,
        description: text.description,
        url: indexUrl,
        inLanguage: localeCode(locale),
        blogPost: entries.map((entry) => ({
          '@type': 'BlogPosting',
          headline: entry.title,
          url: absolutePageUrl(entry.url),
          ...(entry.date ? { datePublished: entry.date } : {}),
          ...(entry.description ? { description: entry.description } : {}),
        })),
      },
      {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        name: text.title,
        url: indexUrl,
        numberOfItems: entries.length,
        itemListElement: entries.map(({ title, url }, i) => ({
          '@type': 'ListItem',
          position: i + 1,
          name: title,
          url: absolutePageUrl(url),
        })),
      },
    ],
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
        numberOfItems: entries.length,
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

/** Concise <title> overrides for long blog/guide headlines so SERPs avoid truncation while visible H1 stays intact. */
const BLOG_SEARCH_TITLES: Partial<Record<BlogLocale, Record<string, string>>> = {
  en: {
    '1k-stars-remotion-video': "Making Lody's 1K GitHub Stars Video with Remotion",
    'guides/mobile-conductor-alternative': 'Mobile Conductor Alternative for Git Worktrees',
    'guides/remote-control-claude-code-codex-from-phone':
      'Remote Control Claude Code & Codex from Phone',
    'guides/switch-claude-code-codex-antigravity':
      'Claude Code Limit? Switch to Codex or Antigravity',
    'handoff-claude-code-session': 'Share & Hand Off a Claude Code Session with Team',
    'lody-is-now-open-source': 'Lody Is Now Open Source: Shared Coding Agent Workspace',
  },
  zh: {
    'guides/mobile-conductor-alternative': '支持手机控制的 Conductor 替代方案：并行 Git Worktree',
  },
  'zh-hant': {
    'guides/mobile-conductor-alternative': '支援手機控制的 Conductor 替代方案：平行 Git Worktree',
  },
  ja: {
    'guides/remote-control-claude-code-codex-from-phone':
      'Claude Code・Codex をスマホからリモート操作する 4 つの方法',
  },
  es: {
    '1k-stars-remotion-video': 'Cómo hicimos el video 1K de Lody en código con Remotion',
    'guides/deepseek-harness-desktop-mobile-remote':
      'DeepSeek Harness en escritorio, móvil y hosts',
    'guides/mobile-conductor-alternative': 'Alternativa móvil a Conductor para Git worktrees',
    'guides/remote-control-claude-code-codex-from-phone':
      'Controla Claude Code y Codex desde tu móvil',
    'guides/switch-claude-code-codex-antigravity':
      '¿Límite de Claude Code? Cambia a Codex o Antigravity',
    'handoff-claude-code-session': 'Cómo compartir y traspasar una sesión de Claude Code',
    'lody-is-now-open-source': 'Lody es open source: espacio para equipos y agentes IA',
  },
  fr: {
    '1k-stars-remotion-video': 'Les coulisses de la vidéo des 1K étoiles de Lody',
    'guides/how-to-orchestrate-any-coding-agent-in-lody':
      'Orchestrer n’importe quel agent de code dans Lody',
    'guides/mobile-conductor-alternative': 'Alternative mobile à Conductor pour worktrees Git',
    'guides/remote-control-claude-code-codex-from-phone':
      'Contrôler Claude Code et Codex depuis son téléphone',
    'guides/switch-claude-code-codex-antigravity':
      'Limite Claude Code ? Passez à Codex ou Antigravity',
    'handoff-claude-code-session': 'Partager et relayer une session Claude Code en équipe',
    'lody-is-now-open-source': 'Lody est open source : espace partagé pour agents IA',
  },
  ru: {
    '1k-stars-remotion-video': 'Как мы сделали видео Lody к 1K звёзд на Remotion',
    'guides/deepseek-harness-desktop-mobile-remote': 'DeepSeek Harness на десктопе и мобильных',
    'guides/how-to-orchestrate-any-coding-agent-in-lody':
      'Как оркестрировать любых кодинг-агентов в Lody',
    'guides/mobile-conductor-alternative': 'Мобильная альтернатива Conductor для Git worktree',
    'guides/remote-control-claude-code-codex-from-phone':
      'Управление Claude Code и Codex с телефона',
    'guides/switch-claude-code-codex-antigravity':
      'Лимит Claude Code? Переходите на Codex и Antigravity',
    'handoff-claude-code-session': 'Как передать сессию Claude Code команде',
    'lody-is-now-open-source': 'Lody стал open source: пространство для кодинг-агентов',
  },
};

export function blogPostHead(locale: BlogLocale, data: BlogEntry): SiteHead {
  const guide = isBlogGuide(data);
  const translations = data.translations ?? SITE_LOCALES;
  const alternates = translations.map((lang) => ({
    lang: localeCode(lang),
    path: localizeSitePath(`/blog/${data.slug}`, lang),
  }));
  const normalizedUrl = data.url.replace(/\/+$/u, '') || '/';
  const datePublished = data.date ?? pagePublished[normalizedUrl] ?? pageLastmod[normalizedUrl];
  const dateModified = latestIsoDate([data.updatedAt, pageLastmod[normalizedUrl], datePublished]);
  const homeUrl = absolutePageUrl('/');
  const markdownLink =
    locale === 'en'
      ? [
          {
            rel: 'alternate',
            type: 'text/markdown',
            href: absoluteSiteUrl(`/blog/${data.slug}.md`),
          },
        ]
      : [];
  const guideVideo = GUIDE_VIDEO_BY_SLUG[data.slug];
  const resolvedImage = data.image ?? guideVideo?.thumbnailUrl ?? `/landing/og-${locale}.jpg`;
  const videoJsonLd = guideVideo
    ? [
        {
          '@context': 'https://schema.org',
          '@type': 'VideoObject',
          name: data.title,
          description: data.description ?? data.title,
          contentUrl: guideVideo.contentUrl,
          thumbnailUrl: absoluteSiteUrl(guideVideo.thumbnailUrl),
          duration: guideVideo.duration,
          inLanguage: localeCode(locale),
          ...(datePublished ? { uploadDate: datePublished } : {}),
          publisher: {
            '@type': 'Organization',
            '@id': `${homeUrl}#organization`,
            name: 'Lody',
            url: homeUrl,
          },
        },
      ]
    : [];

  const headTitle = data.seoTitle ?? BLOG_SEARCH_TITLES[locale]?.[data.slug] ?? data.title;

  return pageHead({
    title: brandTitle(headTitle),
    description: data.description,
    path: data.url,
    locale: localeCode(locale),
    type: 'article',
    publishedTime: datePublished,
    modifiedTime: dateModified,
    image: resolvedImage,
    imageAlt: data.imageAlt,
    alternates: alternates.length > 1 ? alternates : undefined,
    links: [
      ...allFeedLinks(locale),
      ...markdownLink,
      ...(guide ? [{ rel: 'stylesheet', href: guideStyle }] : []),
    ],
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
        description: data.description ?? data.title,
        ...(datePublished ? { datePublished } : {}),
        ...(dateModified ? { dateModified } : {}),
        image: absoluteSiteUrl(resolvedImage),
        ...(data.tag ? { articleSection: data.tag } : {}),
        author: {
          '@type': !data.author || data.authorLink === homeUrl ? 'Organization' : 'Person',
          name: data.author ?? 'Lody',
          ...(data.authorLink ? { url: data.authorLink } : {}),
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
      },
      ...videoJsonLd,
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
