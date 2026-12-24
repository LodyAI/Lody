import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/ko/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'ko', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('ko', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="ko" entries={Route.useLoaderData()} />;
}
