import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/ru/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'ru', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('ru', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="ru" entries={Route.useLoaderData()} />;
}
