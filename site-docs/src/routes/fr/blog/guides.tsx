import { createFileRoute } from '@tanstack/react-router';
import { loadBlogIndexRoute } from '@site/src/blog-loader';
import { BlogGuidesPage, blogGuidesHead } from '@site/src/site-pages/blog';

export const Route = createFileRoute('/fr/blog/guides')({
  loader: () => loadBlogIndexRoute({ data: { locale: 'fr', guidesOnly: true } }),
  head: ({ loaderData }) => blogGuidesHead('fr', loaderData),
  component: Guides,
});

function Guides() {
  return <BlogGuidesPage locale="fr" entries={Route.useLoaderData()} />;
}
