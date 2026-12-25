import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/ja/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'ja', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('ja', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="ja" entries={Route.useLoaderData()} />;
}
