import { SiteAnchor } from '@site/components/site-anchor';
import { ArticleContent, preloadArticle } from '@site/components/article-content';
import { SiteHeading, SitePage } from './site-page';
import {
  formatChangelogDate,
  type ChangelogEntry,
  type ChangelogLocale,
} from '@site/lib/changelog';
import {
  localeCode,
  localizeSitePath,
  type ChangelogPostRouteData,
  type SiteLocale,
} from '@site/src/site-pages/shared';

type ChangelogCopy = {
  title: string;
  lead: string;
  archive: string;

  latestTag: string;
  releaseCount: (n: number) => string;
  permalink: string;
  back: string;
  newer: string;
  older: string;
};

const copy: Record<SiteLocale, ChangelogCopy> = {
  en: {
    title: 'Changelog',
    archive: 'Earlier releases',
    lead: 'Every release, improvement, and fix shipped to Lody',

    latestTag: 'Latest',
    releaseCount: (n: number) => `${n} release${n === 1 ? '' : 's'}`,
    permalink: 'Read the full release notes',
    back: 'All releases',
    newer: 'Newer release',
    older: 'Older release',
  },
  zh: {
    title: '更新日志',
    archive: '历史版本',
    lead: 'Lody 的每一次发布、改进与修复',

    latestTag: '最新',
    releaseCount: (n: number) => `${n} 个版本`,
    permalink: '查看完整更新说明',
    back: '全部版本',
    newer: '更新的版本',
    older: '更早的版本',
  },
  'zh-hant': {
    title: '更新日誌',
    archive: '歷史版本',
    lead: 'Lody 的每一次發佈、改進與修正',

    latestTag: '最新',
    releaseCount: (n: number) => `${n} 個版本`,
    permalink: '查看完整更新說明',
    back: '所有版本',
    newer: '較新版本',
    older: '較早版本',
  },
  ja: {
    title: '更新履歴',
    archive: '過去のリリース',
    lead: 'Lody に届けられたすべてのリリース、改善、修正',

    latestTag: '最新',
    releaseCount: (n: number) => `${n} 件のリリース`,
    permalink: 'リリースノート全文を読む',
    back: 'すべてのリリース',
    newer: '新しいリリース',
    older: '以前のリリース',
  },
  ko: {
    title: '변경 로그',
    archive: '이전 릴리스',
    lead: 'Lody에 반영된 모든 릴리스, 개선 사항 및 버그 수정',

    latestTag: '최신',
    releaseCount: (n: number) => `릴리스 ${n}개`,
    permalink: '전체 릴리스 노트 보기',
    back: '모든 릴리스',
    newer: '최신 릴리스',
    older: '이전 릴리스',
  },
  es: {
    title: 'Novedades',
    archive: 'Versiones anteriores',
    lead: 'Cada lanzamiento, mejora y corrección enviada a Lody',

    latestTag: 'Última',
    releaseCount: (n: number) => `${n} lanzamiento${n === 1 ? '' : 's'}`,
    permalink: 'Leer las notas completas de la versión',
    back: 'Todas las versiones',
    newer: 'Versión más reciente',
    older: 'Versión anterior',
  },
  fr: {
    title: 'Nouveautés',
    archive: 'Versions précédentes',
    lead: 'Chaque version, amélioration et correctif déployé dans Lody',

    latestTag: 'Dernière',
    releaseCount: (n: number) => `${n} version${n === 1 ? '' : 's'}`,
    permalink: 'Lire les notes de version complètes',
    back: 'Toutes les versions',
    newer: 'Version plus récente',
    older: 'Version précédente',
  },
  ru: {
    title: 'История изменений',
    archive: 'Предыдущие версии',
    lead: 'Каждый релиз, улучшение и исправление в Lody',

    latestTag: 'Актуальная',
    releaseCount: (n: number) => {
      const mod10 = n % 10;
      const mod100 = n % 100;
      if (mod10 === 1 && mod100 !== 11) return `${n} релиз`;
      if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} релиза`;
      return `${n} релизов`;
    },
    permalink: 'Читать полные примечания к релизу',
    back: 'Все релизы',
    newer: 'Следующий релиз',
    older: 'Предыдущий релиз',
  },
};

export async function preloadChangelogContent(locale: ChangelogLocale, docPath: string) {
  await preloadArticle('changelog', locale, docPath);
}

// The index only needs frontmatter. Keep older notes reachable without
// JavaScript and fetch the full MDX module only on the detail route.
function archiveByMonth(entries: ChangelogEntry[], locale: ChangelogLocale) {
  const formatter = new Intl.DateTimeFormat(localeCode(locale), {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
  const months = new Map<string, ChangelogEntry[]>();
  for (const entry of entries) {
    const key = entry.date?.slice(0, 7) ?? '';
    const group = months.get(key);
    if (group) group.push(entry);
    else months.set(key, [entry]);
  }
  return Array.from(months, ([key, releases]) => ({
    label: /^\d{4}-\d{2}$/u.test(key)
      ? formatter.format(new Date(key + '-01T00:00:00Z'))
      : copy[locale].archive,
    releases,
  }));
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

export function ChangelogIndexPage({
  entries,
  locale,
}: {
  entries: ChangelogEntry[];
  locale: ChangelogLocale;
}) {
  const t = copy[locale];
  const recent = entries.slice(0, 6);
  const archive = archiveByMonth(entries.slice(recent.length), locale);

  return (
    <SitePage locale={locale}>
      <main className="cl-container">
        <SiteHeading title={t.title} lead={t.lead} />
        <ol className="cl-timeline">
          {recent.map((entry, index) => {
            const dateLabel = formatChangelogDate(entry.date, locale) ?? entry.title;

            return (
              <li className="cl-release" key={entry.url}>
                <div className="cl-aside">
                  <time className="cl-date" dateTime={entry.date}>
                    {dateLabel}
                  </time>
                  <SiteAnchor className="cl-version" href={entry.url}>
                    v{entry.version}
                  </SiteAnchor>
                  {index === 0 ? <span className="cl-latest">{t.latestTag}</span> : null}
                </div>
                <div className="cl-rail" aria-hidden="true">
                  <span className={index === 0 ? 'cl-node cl-node--active' : 'cl-node'} />
                  {index < recent.length - 1 ? <span className="cl-rail-line" /> : null}
                </div>
                <div className="cl-body">
                  {entry.description && <p>{entry.description}</p>}
                  <SiteAnchor
                    className="cl-permalink"
                    href={entry.url}
                    aria-label={t.permalink + ' · v' + entry.version}
                  >
                    {t.permalink}
                    <ArrowRightIcon />
                  </SiteAnchor>
                </div>
              </li>
            );
          })}
        </ol>
        {archive.length > 0 ? (
          <section className="cl-archive">
            <h2>{t.archive}</h2>
            {archive.map(({ label, releases }) => (
              <details key={label}>
                <summary>
                  {label}
                  <span>{t.releaseCount(releases.length)}</span>
                  <ArrowRightIcon />
                </summary>
                <ol>
                  {releases.map((entry) => (
                    <li key={entry.url}>
                      <SiteAnchor href={entry.url}>
                        <span>v{entry.version}</span>
                        <time dateTime={entry.date}>{entry.date ?? entry.title}</time>
                        {entry.description && <p>{entry.description}</p>}
                      </SiteAnchor>
                    </li>
                  ))}
                </ol>
              </details>
            ))}
          </section>
        ) : null}
      </main>
    </SitePage>
  );
}

export function ChangelogDetailPage({
  entry,
  newer,
  older,
  localeFallbacks,
  locale,
}: ChangelogPostRouteData & { locale: ChangelogLocale }) {
  const t = copy[locale];
  const dateLabel = formatChangelogDate(entry.date, locale) ?? entry.title;
  const changelogHref = localizeSitePath('/changelog', locale);

  return (
    <SitePage locale={locale} localeFallbacks={localeFallbacks} water="short">
      <main>
        <article className="cl-detail">
          <SiteAnchor className="cl-back" href={changelogHref}>
            <ArrowLeftIcon />
            {t.back}
          </SiteAnchor>

          <header className="cl-detail-header">
            <div className="cl-detail-tags">
              <time dateTime={entry.date}>{dateLabel}</time>
            </div>
            <h1 className="cl-detail-title">v{entry.version}</h1>
            {entry.description ? <p className="cl-detail-lead">{entry.description}</p> : null}
          </header>

          <div className="cl-prose">
            <ArticleContent collection="changelog" locale={locale} docPath={entry.docPath} />
          </div>

          {newer || older ? (
            <nav className="cl-pager">
              {older ? (
                <SiteAnchor className="cl-pager-link" href={older.url}>
                  <span className="cl-pager-dir">{t.older}</span>
                  <span className="cl-pager-label">
                    {formatChangelogDate(older.date, locale) ?? older.title}
                  </span>
                  <span className="cl-pager-version">v{older.version}</span>
                </SiteAnchor>
              ) : (
                <span />
              )}
              {newer ? (
                <SiteAnchor className="cl-pager-link cl-pager-link--next" href={newer.url}>
                  <span className="cl-pager-dir">{t.newer}</span>
                  <span className="cl-pager-label">
                    {formatChangelogDate(newer.date, locale) ?? newer.title}
                  </span>
                  <span className="cl-pager-version">v{newer.version}</span>
                </SiteAnchor>
              ) : (
                <span />
              )}
            </nav>
          ) : null}
        </article>
      </main>
    </SitePage>
  );
}
