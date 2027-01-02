import { SiteAnchor } from '@site/components/site-anchor';
import { ArticleContent, preloadArticle } from '@site/components/article-content';
import { SiteHeading, SitePage } from './site-page';
import { formatBlogDate, isBlogGuide, type BlogEntry, type BlogLocale } from '@site/lib/blog';
import { pageLastmod } from '@site/lib/page-lastmod.generated';
import { localizeSitePath, SITE_LOCALES, type SiteLocale } from '@site/src/site-pages/shared';
import type { ReactNode } from 'react';
import blogCovers from '../scripts/blog-covers.json';

type BlogCopy = {
  title: string;
  dek: string;
  team: string;
  guides: string;
  allGuides: string;
  featured: string;
  verifiedDate: (date: string) => string;
  readTime: (minutes: number) => string;
  emptyTitle: string;
  emptyDescription: string;
  back: string;
  read: string;
  adjacent: string;
  older: string;
  newer: string;
};

export const blogCopy: Record<SiteLocale, BlogCopy> = {
  en: {
    title: 'Blog',
    dek: 'Product updates, engineering stories, and practical guides from Lody.',
    team: 'From the team',
    guides: 'Guides',
    allGuides: 'All guides',
    featured: 'Featured',
    verifiedDate: (date: string) => `Last verified ${date}`,
    readTime: (minutes: number) => `${minutes} min read`,
    emptyTitle: 'No posts yet',
    emptyDescription: "We're still writing. Check back soon.",
    back: 'Back to blog',
    read: 'Read',
    adjacent: 'More posts',
    older: 'Older post',
    newer: 'Newer post',
  },
  zh: {
    title: '博客',
    dek: '来自 Lody 团队的产品动态、工程实践与使用指南',
    team: '团队文章',
    guides: '使用指南',
    allGuides: '全部指南',
    featured: '精选',
    verifiedDate: (date: string) => `最近核验：${date}`,
    readTime: (minutes: number) => `${minutes} 分钟阅读`,
    emptyTitle: '暂无文章',
    emptyDescription: '我们还在准备内容，稍后再来看看。',
    back: '返回博客',
    read: '阅读',
    adjacent: '更多文章',
    older: '更早的文章',
    newer: '更新的文章',
  },
  'zh-hant': {
    title: '部落格',
    dek: '來自 Lody 團隊的產品動態、工程實務與使用指南',
    team: '團隊文章',
    guides: '使用指南',
    allGuides: '所有指南',
    featured: '精選',
    verifiedDate: (date: string) => `最近核驗：${date}`,
    readTime: (minutes: number) => `閱讀約 ${minutes} 分鐘`,
    emptyTitle: '尚無文章',
    emptyDescription: '我們正在撰寫內容，歡迎稍後再來看看。',
    back: '返回部落格',
    read: '閱讀',
    adjacent: '更多文章',
    older: '較早的文章',
    newer: '較新的文章',
  },
  ja: {
    title: 'ブログ',
    dek: 'Lody の最新情報、開発の舞台裏、使い方のガイド',
    team: 'チームの記事',
    guides: 'ガイド',
    allGuides: 'ガイド一覧へ戻る',
    featured: 'おすすめ',
    verifiedDate: (date: string) => `最終検証：${date}`,
    readTime: (minutes: number) => `読了目安 ${minutes} 分`,
    emptyTitle: '記事はまだありません',
    emptyDescription: '現在執筆中です。また後日お越しください。',
    back: 'ブログ一覧へ戻る',
    read: '読む',
    adjacent: 'その他の記事',
    older: '前の記事',
    newer: '次の記事',
  },
  ko: {
    title: '블로그',
    dek: 'Lody의 제품 소식, 개발 이야기, 사용 가이드',
    team: '팀 소식',
    guides: '가이드',
    allGuides: '전체 가이드',
    featured: '추천',
    verifiedDate: (date: string) => `최근 검증: ${date}`,
    readTime: (minutes: number) => `${minutes}분 소요`,
    emptyTitle: '아직 게시물이 없습니다',
    emptyDescription: '콘텐츠를 준비 중입니다. 곧 다시 방문해 주세요.',
    back: '블로그로 돌아가기',
    read: '읽기',
    adjacent: '더 많은 글',
    older: '이전 글',
    newer: '다음 글',
  },
  es: {
    title: 'Blog',
    dek: 'Novedades, historias de ingeniería y guías prácticas de Lody.',
    team: 'Del equipo',
    guides: 'Guías',
    allGuides: 'Todas las guías',
    featured: 'Destacado',
    verifiedDate: (date: string) => `Verificado el ${date}`,
    readTime: (minutes: number) => `${minutes} min de lectura`,
    emptyTitle: 'Aún no hay publicaciones',
    emptyDescription: 'Todavía estamos escribiendo. Vuelve pronto.',
    back: 'Volver al blog',
    read: 'Leer',
    adjacent: 'Más artículos',
    older: 'Artículo anterior',
    newer: 'Artículo más reciente',
  },
  fr: {
    title: 'Blog',
    dek: 'Actualités, coulisses du développement et guides pratiques de Lody.',
    team: 'Articles de l’équipe',
    guides: 'Guides',
    allGuides: 'Tous les guides',
    featured: 'À la une',
    verifiedDate: (date: string) => `Vérifié le ${date}`,
    readTime: (minutes: number) => `${minutes} min de lecture`,
    emptyTitle: 'Aucun article pour le moment',
    emptyDescription: 'Nous sommes encore en train de rédiger. Revenez bientôt.',
    back: 'Retour au blog',
    read: 'Lire',
    adjacent: "Plus d'articles",
    older: 'Article précédent',
    newer: 'Article suivant',
  },
  ru: {
    title: 'Блог',
    dek: 'Новости Lody, рассказы о разработке и практические руководства.',
    team: 'От команды',
    guides: 'Руководства',
    allGuides: 'Все руководства',
    featured: 'В центре внимания',
    verifiedDate: (date: string) => `Проверено ${date}`,
    readTime: (minutes: number) => `${minutes} мин чтения`,
    emptyTitle: 'Публикаций пока нет',
    emptyDescription: 'Мы ещё готовим материалы. Загляните чуть позже.',
    back: 'Назад к блогу',
    read: 'Читать',
    adjacent: 'Другие публикации',
    older: 'Предыдущая запись',
    newer: 'Следующая запись',
  },
};

function isExternalLink(href: string) {
  return /^(?:[a-z]+:)?\/\//iu.test(href);
}

function hasText(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

export async function preloadBlogContent(locale: BlogLocale, docPath: string) {
  await preloadArticle('blog', locale, docPath);
}

function ArrowRightIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="M5 12h14" />
      <path d="m13 5 7 7-7 7" />
    </svg>
  );
}

function ArrowLeftIcon() {
  return (
    <svg
      aria-hidden="true"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="M19 12H5" />
      <path d="m12 19-7-7 7-7" />
    </svg>
  );
}

/** Joins meta parts with dots; renders nothing when every part is absent. */
function MetaLine({ className, items }: { className?: string; items: ReactNode[] }) {
  const parts = items.filter((item) => item !== null && item !== undefined);
  if (parts.length === 0) return null;

  return (
    <p className={className === undefined ? 'blog-meta' : `blog-meta ${className}`}>{parts}</p>
  );
}

function dateItem(entry: BlogEntry, locale: BlogLocale): ReactNode {
  const label = formatBlogDate(entry.date, locale);
  if (!hasText(entry.date) || !hasText(label)) return null;
  return (
    <time dateTime={entry.date} key="date">
      {label}
    </time>
  );
}

function authorItem(entry: BlogEntry, linked = true): ReactNode {
  if (!hasText(entry.author)) return null;
  if (!linked || !hasText(entry.authorLink)) return <span key="author">{entry.author}</span>;

  const external = isExternalLink(entry.authorLink);
  return (
    <SiteAnchor
      href={entry.authorLink}
      key="author"
      rel={external ? 'noreferrer' : undefined}
      target={external ? '_blank' : undefined}
    >
      {entry.author}
    </SiteAnchor>
  );
}

function tagItem(entry: BlogEntry): ReactNode {
  return hasText(entry.tag) ? (
    <span key="tag" className="blog-tag">
      {entry.tag}
    </span>
  ) : null;
}

function readTimeItem(entry: BlogEntry, locale: BlogLocale): ReactNode {
  const minutes = entry.readingMinutes;
  if (minutes === undefined || minutes <= 0) return null;
  return <span key="read">{blogCopy[locale].readTime(minutes)}</span>;
}

// Local derivatives keep the original URLs available for social previews.
// Storing the aspect ratio also reserves space before a cover is decoded.
const responsiveCovers: Record<string, number[]> = blogCovers;

// Decorative covers need no alt text. Describe any message unique to the art.
function BlogCover({
  src,
  alt = '',
  className,
  eager = false,
}: {
  src: string;
  alt?: string;
  className: string;
  eager?: boolean;
}) {
  const size = responsiveCovers[src];
  const base = src.replace(/\.[^./]+$/u, '');
  return (
    <img
      alt={alt}
      className={className}
      width={size?.[0]}
      height={size?.[1]}
      srcSet={size ? `${base}-720.webp 720w, ${base}-1280.webp 1280w` : undefined}
      sizes={size ? '(max-width: 800px) 90vw, 736px' : undefined}
      decoding="async"
      loading={eager ? 'eager' : 'lazy'}
      src={src}
    />
  );
}

function AdjacentLink({
  entry,
  label,
  direction,
}: {
  entry: BlogEntry;
  label: string;
  direction: 'previous' | 'next';
}) {
  return (
    <SiteAnchor
      className={`blog-adjacent__link blog-adjacent__link--${direction}`}
      href={entry.url}
      rel={direction === 'previous' ? 'prev' : 'next'}
    >
      <span className="blog-adjacent__label">
        {direction === 'previous' ? <ArrowLeftIcon /> : null}
        {label}
        {direction === 'next' ? <ArrowRightIcon /> : null}
      </span>
      <span className="blog-adjacent__title">{entry.title}</span>
    </SiteAnchor>
  );
}

function verifiedDateItem(entry: BlogEntry, locale: BlogLocale): ReactNode {
  if (!isBlogGuide(entry)) return null;
  const normalizedUrl = entry.url.replace(/\/+$/u, '') || '/';
  const candidates = [entry.updatedAt, pageLastmod[normalizedUrl], entry.date].filter(
    (value): value is string => hasText(value)
  );
  const verified = candidates.sort().at(-1);
  const label = formatBlogDate(verified, locale);
  if (!hasText(verified) || !hasText(label)) return null;
  return (
    <time dateTime={verified} key="verified">
      {blogCopy[locale].verifiedDate(label)}
    </time>
  );
}

function BlogList({
  entries,
  locale,
  guides,
}: {
  entries: BlogEntry[];
  locale: BlogLocale;
  guides: boolean;
}) {
  return (
    <ol className="blog-list">
      {entries.map((entry) => (
        <li key={entry.url}>
          <SiteAnchor className="blog-row" href={entry.url}>
            <div className="blog-row__body">
              <MetaLine
                items={[
                  guides ? null : tagItem(entry),
                  dateItem(entry, locale),
                  readTimeItem(entry, locale),
                  guides ? authorItem(entry, false) : null,
                ]}
              />
              <h2 className="blog-row__title">{entry.title}</h2>
              {hasText(entry.description) ? (
                <p className="blog-row__dek">{entry.description}</p>
              ) : null}
            </div>
            <ArrowRightIcon />
          </SiteAnchor>
        </li>
      ))}
    </ol>
  );
}

export function BlogIndexPage({
  entries,
  locale,
  guides = false,
}: {
  entries: BlogEntry[];
  locale: BlogLocale;
  guides?: boolean;
}) {
  const text = blogCopy[locale];
  const featured = guides ? undefined : entries[0];
  const rest = featured ? entries.slice(1) : entries;

  return (
    <SitePage locale={locale} water="none">
      <main className="blog-container">
        <SiteHeading title={guides ? text.guides : text.title} lead={text.dek} />
        <nav className="blog-tabs" aria-label={text.title}>
          <SiteAnchor exact href={localizeSitePath('/blog', locale)}>
            {text.team}
          </SiteAnchor>
          <SiteAnchor exact href={localizeSitePath('/blog/guides', locale)}>
            {text.guides}
          </SiteAnchor>
        </nav>
        {featured ? (
          <SiteAnchor className="blog-lead" href={featured.url}>
            <div className="blog-lead__body">
              <MetaLine
                className="blog-lead__date"
                items={[
                  featured.featured ? (
                    <span key="featured" className="blog-featured">
                      {text.featured}
                    </span>
                  ) : null,
                  tagItem(featured),
                  dateItem(featured, locale),
                ]}
              />
              <h2 className="blog-lead__title">{featured.title}</h2>
              {hasText(featured.description) ? (
                <p className="blog-lead__dek">{featured.description}</p>
              ) : null}
              <MetaLine
                className="blog-lead__byline"
                items={[authorItem(featured, false), readTimeItem(featured, locale)]}
              />
              <span className="blog-lead__read">
                {text.read}
                <ArrowRightIcon />
              </span>
            </div>
            {hasText(featured.image) ? (
              <BlogCover
                className="blog-lead__cover"
                eager
                src={featured.image}
                alt={featured.imageAlt}
              />
            ) : null}
          </SiteAnchor>
        ) : null}
        {rest.length > 0 ? <BlogList entries={rest} locale={locale} guides={guides} /> : null}
        {entries.length === 0 ? (
          <section className="blog-empty">
            <h2>{text.emptyTitle}</h2>
            <p>{text.emptyDescription}</p>
          </section>
        ) : null}
      </main>
    </SitePage>
  );
}

export function BlogPostPage({
  entry,
  locale,
  previous,
  next,
}: {
  entry: BlogEntry;
  locale: BlogLocale;
  previous?: BlogEntry;
  next?: BlogEntry;
}) {
  const text = blogCopy[locale];
  const guide = isBlogGuide(entry);
  const indexHref = localizeSitePath(guide ? '/blog/guides' : '/blog', locale);
  const { translations } = entry;
  const fallbacks = translations
    ? Object.fromEntries(
        SITE_LOCALES.filter((lang) => !translations.includes(lang)).map((lang) => [
          lang,
          localizeSitePath('/blog/guides', lang),
        ])
      )
    : undefined;

  return (
    <SitePage locale={locale} localeFallbacks={fallbacks} water="none">
      <main>
        <article className={guide ? 'blog-article blog-guide' : 'blog-article'}>
          <SiteAnchor exact className="blog-back" href={indexHref}>
            <ArrowLeftIcon />
            {guide ? text.allGuides : text.back}
          </SiteAnchor>

          <header className="blog-article-header">
            <MetaLine
              className="blog-article-meta"
              items={[
                guide ? null : tagItem(entry),
                guide ? verifiedDateItem(entry, locale) : dateItem(entry, locale),
                readTimeItem(entry, locale),
                authorItem(entry),
              ]}
            />
            <h1 className="blog-article-title">{entry.title}</h1>
            {hasText(entry.description) ? (
              <p className="blog-article-dek">{entry.description}</p>
            ) : null}
          </header>

          {hasText(entry.image) ? (
            <BlogCover
              className="blog-article-cover"
              eager
              src={entry.image}
              alt={entry.imageAlt}
            />
          ) : null}

          <div className="blog-prose">
            <ArticleContent collection="blog" locale={locale} docPath={entry.docPath} />
          </div>

          {previous || next ? (
            <nav aria-label={text.adjacent} className="blog-adjacent">
              {previous ? (
                <AdjacentLink direction="previous" entry={previous} label={text.older} />
              ) : null}
              {next ? <AdjacentLink direction="next" entry={next} label={text.newer} /> : null}
            </nav>
          ) : null}
        </article>
      </main>
    </SitePage>
  );
}
