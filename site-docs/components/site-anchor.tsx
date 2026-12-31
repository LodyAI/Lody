import { Link as RouterLink, useRouter } from '@tanstack/react-router';
import type { ComponentProps } from 'react';
import { appOwnedRel, isSitePageHref, siteHref, SITE_URL } from '../lib/site-url.mjs';

// Site pages use the router after hydration. App-owned URLs, downloads, anchors
// and external links keep the browser's normal navigation and download behavior.
export function SiteAnchor({
  href,
  rel,
  prefetch = true,
  exact = false,
  ...props
}: ComponentProps<'a'> & { prefetch?: boolean; exact?: boolean }) {
  const router = useRouter();
  const download = props.download !== undefined && props.download !== false;
  const normalized = href === undefined || download ? href : siteHref(href);
  if (
    !href?.startsWith('/') ||
    !isSitePageHref(href) ||
    download ||
    (props.target && props.target !== '_self')
  ) {
    return <a {...props} href={normalized} rel={appOwnedRel(href, rel)} />;
  }
  const url = new URL(normalized!, SITE_URL);
  return (
    <RouterLink
      to={url.pathname as never}
      search={router.options.parseSearch(url.search) as never}
      hash={url.hash.slice(1)}
      activeOptions={exact ? { exact: true, includeSearch: false } : undefined}
      preload={prefetch ? 'intent' : false}
      rel={rel}
      {...props}
    />
  );
}
