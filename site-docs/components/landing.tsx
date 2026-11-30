import { SiteAnchor } from '@site/components/site-anchor';
import type { SiteLocale } from '@site/src/site-pages/shared';
import { HomeExperience } from './home-experience';
import { LANDING_COPY } from './landing-copy';
import { OptionalEnhancement } from './optional-enhancement';
import { LandingPromoBanner } from './promo-banner';
import { SiteFooter } from './site-footer';
import { SiteNav } from './site-nav';

export type LandingLocale = SiteLocale;

export function LandingPage({ locale }: { locale: LandingLocale }) {
  const t = LANDING_COPY[locale];

  return (
    <div className="home">
      <SiteAnchor className="home-skip-link" href="#main-content">
        {t.skipToContent}
      </SiteAnchor>

      <SiteNav locale={locale} />

      <OptionalEnhancement>
        <LandingPromoBanner locale={locale} />
      </OptionalEnhancement>

      <HomeExperience
        subscriptions={t.subscriptions}
        orchestration={t.orchestration}
        cli={t.cli}
        power={t.power}
        mobileDeep={t.mobileDeep}
        cta={t.cta}
        hero={t.hero}
        locale={locale}
      />

      <SiteFooter locale={locale} />
    </div>
  );
}
