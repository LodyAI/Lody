import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/zh/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'zh', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('zh', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="zh" entries={Route.useLoaderData()} />;
}
