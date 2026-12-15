import { preload } from 'react-dom';
import type { ReactNode } from 'react';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { LightRibbon } from './landing-ribbon';
import { SiteFooter } from './site-footer';
import { SiteNav } from './site-nav';

type SitePageProps = {
  locale: SiteLocale;
  localeFallbacks?: Partial<Record<SiteLocale, string>>;
  reading?: boolean;
  children: ReactNode;
};

/** All subpages use the still frame. Long reads get a shorter fade. */
export function SitePage({ locale, localeFallbacks, reading, children }: SitePageProps) {
  // Discover the first visible image before the hydration scripts. Browsers
  // without AVIF support skip this hint and use the picture's WebP fallback.
  preload('/landing/current.avif', { as: 'image', type: 'image/avif', fetchPriority: 'high' });
  return (
    <div className="site-frame site-page" data-locale={locale} data-reading={reading}>
      <SiteNav locale={locale} localeFallbacks={localeFallbacks} />
      <LightRibbon eager />
      {children}
      <SiteFooter locale={locale} />
    </div>
  );
}

export function SiteHeading({
  title,
  lead,
  children,
}: {
  title: string;
  lead: string;
  children?: ReactNode;
}) {
  return (
    <header className="site-heading">
      <h1>{title}</h1>
      <p>{lead}</p>
      {children}
    </header>
  );
}
