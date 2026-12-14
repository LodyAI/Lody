import type { SiteLocale } from '@site/src/site-pages/shared';
import type { ClientLoader } from 'fumadocs-mdx/runtime/browser';
import type { MDXComponents } from 'mdx/types';

const suffix = {
  en: 'En',
  zh: 'Zh',
  'zh-hant': 'ZhHant',
  ja: 'Ja',
  ko: 'Ko',
  es: 'Es',
  fr: 'Fr',
  ru: 'Ru',
} as const satisfies Record<SiteLocale, string>;

type Collection = 'docs' | 'blog' | 'changelog' | 'pages';
type CollectionId = `${Collection}${(typeof suffix)[SiteLocale]}`;

const loaders = new Map<CollectionId, ClientLoader<unknown, undefined>>();

// Route heads are eagerly imported even on the homepage. Only a matched article
// loader should fetch the MDX registry and its renderers. Keep the page layout
// synchronous so that hydration never replaces its heading with a suspense fallback.
export async function preloadArticle(collection: Collection, locale: SiteLocale, docPath: string) {
  const id: CollectionId = `${collection}${suffix[locale]}`;
  const existing = loaders.get(id);
  if (existing) {
    await existing.preload(docPath);
    return;
  }

  const [{ default: collections }, { getMDXComponents }] = await Promise.all([
    import('@site/.source/browser'),
    import('@site/components/mdx'),
  ]);
  let loader = loaders.get(id);
  if (!loader) {
    const components = getMDXComponents(collection === 'changelog' ? changelogHeadings : {});
    loader = collections[id].createClientLoader({
      id,
      component: ({ default: MDX }) => <MDX components={components} />,
    });
    loaders.set(id, loader);
  }
  await loader.preload(docPath);
}

export function ArticleContent({
  collection,
  locale,
  docPath,
}: {
  collection: Collection;
  locale: SiteLocale;
  docPath: string;
}) {
  const id: CollectionId = `${collection}${suffix[locale]}`;
  const loader = loaders.get(id);
  if (!loader) throw new Error(`Missing article preload for ${id}/${docPath}`);
  return loader.useContent(docPath);
}

// The release rail already shows the version and date. Keep its headings plain.
const changelogHeadings: MDXComponents = {
  h1: (props) => <h2 {...props} />,
  h2: (props) => <h2 {...props} />,
  h3: (props) => <h3 {...props} />,
  h4: (props) => <h4 {...props} />,
};
