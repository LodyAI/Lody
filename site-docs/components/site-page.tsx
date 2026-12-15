import { preload } from 'react-dom';
import type { ReactNode } from 'react';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { LightRibbon } from './landing-ribbon';
import { SiteFooter } from './site-footer';
import { SiteNav } from './site-nav';

type SitePageProps = {
  locale: SiteLocale;
  localeFallbacks?: Partial<Record<SiteLocale, string>>;
  water?: 'full' | 'short' | 'none';
  children: ReactNode;
};

export function SitePage({ locale, localeFallbacks, water = 'full', children }: SitePageProps) {
  // Discover the first visible image before the hydration scripts. Browsers
  // without AVIF support skip this hint and use the picture's WebP fallback.
  if (water !== 'none') {
    preload('/landing/current.avif', { as: 'image', type: 'image/avif', fetchPriority: 'high' });
  }
  return (
    <div className="site-frame site-page" data-locale={locale} data-water={water}>
      <SiteNav locale={locale} localeFallbacks={localeFallbacks} />
      {water !== 'none' && <LightRibbon />}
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
