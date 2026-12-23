import { loadChangelogIndexRoute } from '@site/src/changelog-loader';
import { ChangelogIndexRoutePage, changelogIndexHead } from '@site/src/site-pages/changelog';
import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/zh-hant/changelog/')({
  loader: () => loadChangelogIndexRoute({ data: { locale: 'zh-hant' } }),
  head: () => changelogIndexHead('zh-hant'),
  component: ChangelogIndex,
});

function ChangelogIndex() {
  const entries = Route.useLoaderData();

  return <ChangelogIndexRoutePage entries={entries} locale="zh-hant" />;
}
