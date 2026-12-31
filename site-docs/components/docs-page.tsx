import { SitePage } from './site-page';
import { docsLabel } from './site-nav';
import { ArticleContent } from '@site/components/article-content';
import { formatBlogDate } from '@site/lib/blog';
import { baseOptions } from '@site/lib/layout.shared';
import { deserializePageTree } from 'fumadocs-core/source/client';
import type { TOCItemType } from 'fumadocs-core/toc';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import type { DocsRouteData, SerializedTocItem, SiteLocale } from '@site/src/site-pages/shared';

const updatedLabelByLocale: Record<SiteLocale, string> = {
  en: 'Last updated',
  zh: '最后更新',
  'zh-hant': '最後更新',
  ja: '最終更新',
  ko: '최종 업데이트',
  es: 'Última actualización',
  fr: 'Dernière mise à jour',
  ru: 'Последнее обновление',
};

function deserializeToc(toc: SerializedTocItem[]): TOCItemType[] {
  return toc.map((item) => ({
    ...item,
    title: <span dangerouslySetInnerHTML={{ __html: item.title }} />,
  }));
}

export function DocsRoutePage({ locale, data }: { locale: SiteLocale; data: DocsRouteData }) {
  // MDX H1s are suppressed; retain their generated anchor on the visible title.
  const titleAnchor = data.toc.find((item) => item.depth === 1)?.url;
  const titleId = titleAnchor ? decodeURIComponent(titleAnchor.slice(1)) : undefined;
  const formattedUpdated = formatBlogDate(data.dateModified, locale);

  return (
    <SitePage locale={locale} water="none">
      <main className="docs-content">
        <DocsLayout
          {...baseOptions(locale, docsLabel(locale))}
          tree={deserializePageTree(data.pageTree)}
          sidebar={{ defaultOpenLevel: 1 }}
        >
          <DocsPage toc={deserializeToc(data.toc)} tableOfContentPopover={{ enabled: false }}>
            <DocsTitle id={titleId} className="scroll-m-28">
              {data.title}
            </DocsTitle>
            <DocsDescription>{data.description}</DocsDescription>
            <DocsBody>
              <ArticleContent
                collection="docs"
                locale={locale}
                docPath={data.docPath}
                hasPreviews={data.hasPreviews}
              />
            </DocsBody>
            {data.dateModified && formattedUpdated ? (
              <p className="mt-6 text-xs text-fd-muted-foreground">
                {updatedLabelByLocale[locale]}:{' '}
                <time dateTime={data.dateModified}>{formattedUpdated}</time>
              </p>
            ) : null}
          </DocsPage>
        </DocsLayout>
      </main>
    </SitePage>
  );
}
