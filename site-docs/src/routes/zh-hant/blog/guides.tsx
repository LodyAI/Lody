import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/zh-hant/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'zh-hant', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('zh-hant', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="zh-hant" entries={Route.useLoaderData()} />;
}
