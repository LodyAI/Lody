import '@site/app/legal.css';
import { ArticleContent, preloadArticle } from '@site/components/article-content';
import { SitePage } from './site-page';
import type { LegalPageEntry, PageLocale } from '@site/lib/pages';

export async function preloadLegalPageContent(locale: PageLocale, docPath: string) {
  await preloadArticle('pages', locale, docPath);
}

export function LegalPage({ entry, locale }: { entry: LegalPageEntry; locale: PageLocale }) {
  return (
    <SitePage locale={locale} water="short">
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
    </SitePage>
  );
}
