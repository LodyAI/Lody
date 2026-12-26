import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'en', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('en', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="en" entries={Route.useLoaderData()} />;
}
