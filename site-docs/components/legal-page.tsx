import '@site/app/legal.css';
import { ArticleContent, preloadArticle } from '@site/components/article-content';
import { SiteNav } from '@site/components/site-nav';
import type { LegalPageEntry, PageLocale } from '@site/lib/pages';

export async function preloadLegalPageContent(locale: PageLocale, docPath: string) {
  await preloadArticle('pages', locale, docPath);
}

export function LegalPage({ entry, locale }: { entry: LegalPageEntry; locale: PageLocale }) {
  return (
    <div className="landing-page-root legal-page-root">
      <SiteNav locale={locale} />
      <main className="legal-page">
        <article className="legal-page__article max-w-3xl">
          <header className="legal-page__header">
            <h1>{entry.title}</h1>
            {entry.description ? <p className="legal-page__lead">{entry.description}</p> : null}
          </header>
          <div className="legal-page__body">
            <ArticleContent collection="pages" locale={locale} docPath={entry.docPath} />
          </div>
        </article>
      </main>
    </div>
  );
}
