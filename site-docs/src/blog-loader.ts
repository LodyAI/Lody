import { isBlogGuide, type BlogEntry, type BlogLocale } from '@site/lib/blog';
import { SITE_LOCALES } from '@site/src/site-pages/shared';
import { createServerFn } from '@tanstack/react-start';
import { notFound } from '@tanstack/react-router';
import { staticFunctionMiddleware } from '@tanstack/start-static-server-functions';

type BlogLocaleInput = {
  locale: BlogLocale;
};

type BlogPostInput = BlogLocaleInput & {
  splat?: string;
};

export type BlogPostRouteData = {
  entry: BlogEntry;
  /** Published before `entry` (entries are newest-first). */
  previous?: BlogEntry;
  /** Published after `entry`. */
  next?: BlogEntry;
};

function slugFromSplat(splat: string | undefined): string[] | undefined {
  const segments = splat?.split('/').filter((segment) => segment.length > 0) ?? [];
  return segments.length > 0 ? segments : undefined;
}

export const loadBlogIndexRoute = createServerFn({ method: 'GET' })
  .middleware([staticFunctionMiddleware])
  .validator((input: BlogLocaleInput & { guidesOnly?: boolean }) => input)
  .handler(async ({ data }): Promise<BlogEntry[]> => {
    const { getBlogEntries } = await import('@site/lib/blog.server');

    const entries = getBlogEntries(data.locale);
    if (data.guidesOnly) return entries.filter(isBlogGuide);

    const team = entries.filter((post) => !isBlogGuide(post));
    const featured = team.findIndex((post) => post.featured);
    if (featured > 0) team.unshift(...team.splice(featured, 1));
    return team;
  });

export const loadBlogPostRoute = createServerFn({ method: 'GET' })
  .middleware([staticFunctionMiddleware])
  .validator((input: BlogPostInput) => input)
  .handler(async ({ data }): Promise<BlogPostRouteData> => {
    const slug = slugFromSplat(data.splat);
    if (!slug) throw notFound();

    const { getBlogEntries, getBlogEntry } = await import('@site/lib/blog.server');
    const posts = getBlogEntries(data.locale);
    const requested = slug.join('/');
    const entry = posts.find((post) => post.slug === requested);
    if (!entry) throw notFound();

    const guide = isBlogGuide(entry);
    const entries = posts.filter((post) => isBlogGuide(post) === guide);
    const index = entries.indexOf(entry);
    const translations = guide
      ? SITE_LOCALES.filter((locale) => getBlogEntry(locale, entry.slug) !== undefined)
      : undefined;

    return {
      entry: { ...entry, translations },
      previous: entries[index + 1],
      next: entries[index - 1],
    };
  });
