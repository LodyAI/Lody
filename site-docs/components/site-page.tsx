import type { ReactNode } from 'react';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { LightRibbon } from './landing-ribbon';
import { SiteNav } from './site-nav';

type SitePageProps = {
  locale: SiteLocale;
  localeFallbacks?: Partial<Record<SiteLocale, string>>;
  water?: 'full' | 'short' | 'none';
  children: ReactNode;
};

export function SitePage({ locale, localeFallbacks, water = 'full', children }: SitePageProps) {
  return (
    <div className="site-frame site-page" data-locale={locale} data-water={water}>
      <SiteNav locale={locale} localeFallbacks={localeFallbacks} />
      {water !== 'none' && <LightRibbon />}
      {children}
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
