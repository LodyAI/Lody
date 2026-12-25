import { SitePage } from './site-page';
import { docsLabel } from './site-nav';
import { ArticleContent } from '@site/components/article-content';
import { baseOptions } from '@site/lib/layout.shared';
import { deserializePageTree } from 'fumadocs-core/source/client';
import type { TOCItemType } from 'fumadocs-core/toc';
import { DocsLayout } from 'fumadocs-ui/layouts/docs';
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/docs/page';
import type { DocsRouteData, SerializedTocItem, SiteLocale } from '@site/src/site-pages/shared';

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
          </DocsPage>
        </DocsLayout>
      </main>
    </SitePage>
  );
}
