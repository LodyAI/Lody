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

const loaders = new Map<string, ClientLoader<unknown, undefined>>();

// Route heads are eagerly imported even on the homepage. Only a matched article
// loader should fetch the MDX registry and its renderers. Keep the page layout
// synchronous so that hydration never replaces its heading with a suspense fallback.
export async function preloadArticle(
  collection: Collection,
  locale: SiteLocale,
  docPath: string,
  hasPreviews = false
) {
  const id: CollectionId = `${collection}${suffix[locale]}`;
  const loaderId = hasPreviews ? id + 'Previews' : id;
  const existing = loaders.get(loaderId);
  if (existing) {
    await existing.preload(docPath);
    return;
  }

  const [{ default: collections }, { getMDXComponents }, previews, blogDiagrams] =
    await Promise.all([
      import('@site/.source/browser'),
      import('@site/components/mdx'),
      hasPreviews ? import('./docs-previews') : undefined,
      collection === 'blog' ? import('./blog-diagrams') : undefined,
    ]);
  let loader = loaders.get(loaderId);
  if (!loader) {
    const components = getMDXComponents(
      collection === 'changelog'
        ? changelogHeadings
        : collection === 'blog'
          ? blogDiagrams
          : previews
    );
    loader = collections[id].createClientLoader({
      id: loaderId,
      component: ({ default: MDX }) => <MDX components={components} />,
    });
    loaders.set(loaderId, loader);
  }
  await loader.preload(docPath);
}

export function ArticleContent({
  collection,
  locale,
  docPath,
  hasPreviews = false,
}: {
  collection: Collection;
  locale: SiteLocale;
  docPath: string;
  hasPreviews?: boolean;
}) {
  const id: CollectionId = `${collection}${suffix[locale]}`;
  const loader = loaders.get(hasPreviews ? id + 'Previews' : id);
  if (!loader) throw new Error(`Missing article preload for ${id}/${docPath}`);
  return loader.useContent(docPath);
}

// The detail header already shows the version. Some translations repeat it as a standalone line.
const changelogHeadings: MDXComponents = {
  p: ({ children, ...props }) =>
    typeof children === 'string' &&
    /^(?:Version|Versión|版本|バージョン|버전|Версия) \d+\.\d+\.\d+$/u.test(children) ? null : (
      <p {...props}>{children}</p>
    ),
  h1: (props) => <h2 {...props} />,
  h2: (props) => <h2 {...props} />,
  h3: (props) => <h3 {...props} />,
  h4: (props) => <h4 {...props} />,
};
