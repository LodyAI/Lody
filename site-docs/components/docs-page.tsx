import { DocsTocLanguageSelect } from '@site/components/docs-toc-language-select';
import { DocsSidebarFooter } from '@site/components/docs-sidebar-footer';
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
    <DocsLayout
      {...baseOptions(locale)}
      tree={deserializePageTree(data.pageTree)}
      sidebar={{
        defaultOpenLevel: 1,
        footer: <DocsSidebarFooter />,
      }}
    >
      <DocsPage
        toc={deserializeToc(data.toc)}
        tableOfContent={{
          header: <DocsTocLanguageSelect />,
        }}
        tableOfContentPopover={{
          header: <DocsTocLanguageSelect />,
        }}
      >
        <DocsTitle id={titleId} className="scroll-m-28">
          {data.title}
        </DocsTitle>
        <DocsDescription>{data.description}</DocsDescription>
        <DocsBody>
          <ArticleContent collection="docs" locale={locale} docPath={data.docPath} />
        </DocsBody>
      </DocsPage>
    </DocsLayout>
  );
}
