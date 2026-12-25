import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/es/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'es', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('es', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="es" entries={Route.useLoaderData()} />;
}
