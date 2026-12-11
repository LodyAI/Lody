'use client';

/**
 * The landing body: hero (title, actions, and the workspace screenshot over
 * layered ASCII jellyfish) → bespoke SVG/ASCII capability sections → closing CTA.
 *
 * Ordinary document flow with free scroll. Visual effects are CSS (dot grids,
 * in-view CSS-animated SVGs, motion-gated scroll timelines) plus three small
 * Canvas2D ASCII marks in the hero; there is no WebGL, no backdrop blur and no
 * scripted demo. Only the hero stage uses a localized Storybook screenshot.
 */

import { useEffect, useRef } from 'react';
import {
  SHOWCASE_ASPECT,
  SHOWCASE_THEMES,
  SHOWCASE_WIDTHS,
  showcaseSrcSet,
} from '@site/lib/landing-showcase';
import { AsciiJellyfish } from './ascii-jellyfish';
import type { LandingLocale } from './landing';
import { LandingAgentsSection, type AgentsSectionCopy } from './landing-agents-section';
import { LandingCommunitySection, type CommunitySectionCopy } from './landing-community-section';
import type { LandingCopy, StageLegendItem } from './landing-copy';
import { LandingCtaSection, type LandingCtaCopy } from './landing-cta-section';
import {
  LandingDailyNotesSection,
  type DailyNotesSectionCopy,
} from './landing-daily-notes-section';
import { LandingHeroDownload } from './landing-hero-download';
import { LandingMobileSection, type MobileSectionCopy } from './landing-mobile-section';
import { LandingRemoteSection, type RemoteSectionCopy } from './landing-remote-section';
import { LandingRolesSection, type RolesSectionCopy } from './landing-roles-section';
import { LandingSecuritySection, type SecuritySectionCopy } from './landing-security-section';
import { LandingTeamSection, type TeamSectionCopy } from './landing-team-section';
import { OptionalEnhancement } from './optional-enhancement';

/** The hero window is at most 1120 CSS px wide. */
const SHOWCASE_SIZES = '(min-width: 1273px) 1120px, 88vw';

export type HeroCopy = LandingCopy['hero'];

/** Marks `[data-inview]` elements while on screen so CSS motion runs only there. */
function useInViewMarks(rootRef: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof IntersectionObserver === 'undefined') return undefined;
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        (entry.target as HTMLElement).dataset.inview = entry.isIntersecting ? 'true' : 'false';
      }
    });
    root.querySelectorAll('[data-inview]').forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [rootRef]);
}

/**
 * The opening stage: the workspace screenshot as the hero's centre, floating in
 * a tonal "sea" panel. Three layered ASCII jellyfish sit under the window: the
 * centre bell rises above its top edge and two tilted marks trail tentacles out
 * of its left and right sides. Scrolling widens the panel to full bleed (CSS
 * scroll timeline, motion-gated); the static state is the panel inset.
 */
function HeroStage({
  locale,
  copy,
}: {
  locale: LandingLocale;
  copy: {
    productDemo: string;
    alt: string;
    legend: readonly [StageLegendItem, StageLegendItem, StageLegendItem];
  };
}) {
  return (
    <div className="home-stage" aria-label={copy.productDemo} role="group">
      <div className="home-stage__sea">
        <div className="home-stage__jellies" data-inview="">
          <span className="home-stage__jelly home-stage__jelly--left">
            <OptionalEnhancement fallback={<span className="ascii-jellyfish__dots" />}>
              <AsciiJellyfish interactive={false} />
            </OptionalEnhancement>
          </span>
          <span className="home-stage__jelly home-stage__jelly--right">
            <OptionalEnhancement fallback={<span className="ascii-jellyfish__dots" />}>
              <AsciiJellyfish interactive={false} />
            </OptionalEnhancement>
          </span>
          <span className="home-stage__jelly home-stage__jelly--center">
            <OptionalEnhancement fallback={<span className="ascii-jellyfish__dots" />}>
              <AsciiJellyfish />
            </OptionalEnhancement>
          </span>
        </div>
        <div className="home-stage__frame">
          <div className="home-stage__viewport">
            {SHOWCASE_THEMES.map((theme) => (
              <picture key={theme} className={`home-stage__shot home-stage__shot--${theme}`}>
                <source
                  type="image/avif"
                  srcSet={showcaseSrcSet(locale, theme, 'avif')}
                  sizes={SHOWCASE_SIZES}
                />
                <img
                  src={`/landing/showcase/${locale}-${theme}-${SHOWCASE_WIDTHS[0]}.webp`}
                  srcSet={showcaseSrcSet(locale, theme, 'webp')}
                  sizes={SHOWCASE_SIZES}
                  width={SHOWCASE_ASPECT.width}
                  height={SHOWCASE_ASPECT.height}
                  alt={copy.alt}
                  loading="lazy"
                  decoding="async"
                />
              </picture>
            ))}
          </div>
        </div>
        <ul className="home-stage__legend">
          {copy.legend.map((item) => (
            <li className="home-stage__legend-item" key={item.code}>
              {item.label}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function HomeExperience({
  locale,
  hero,
  stage,
  team,
  dailyNotes,
  roles,
  remote,
  mobile,
  community,
  agents,
  security,
  cta,
}: {
  locale: LandingLocale;
  hero: HeroCopy;
  stage: LandingCopy['stage'];
  team: TeamSectionCopy;
  dailyNotes: DailyNotesSectionCopy;
  roles: RolesSectionCopy;
  remote: RemoteSectionCopy;
  mobile: MobileSectionCopy;
  community: CommunitySectionCopy;
  agents: AgentsSectionCopy;
  security: SecuritySectionCopy;
  cta: LandingCtaCopy;
}) {
  const mainRef = useRef<HTMLElement | null>(null);
  useInViewMarks(mainRef);

  return (
    <main id="main-content" ref={mainRef} className="home-main">
      <section className="home-hero" aria-labelledby="home-hero-title">
        <div className="home-hero__field" aria-hidden="true" />
        <div className="home-shell home-hero__copy">
          <h1 className="home-hero__title" id="home-hero-title">
            {hero.prefix}
            {hero.suffix ? (
              <>
                <br />
                <span className="home-hero__title-muted">{hero.suffix}</span>
              </>
            ) : null}
          </h1>
          <LandingHeroDownload
            copy={{
              secondary: hero.secondary,
              secondaryHref: hero.secondaryHref,
              secondaryExternal: hero.secondaryExternal,
              labels: hero.labels,
              otherDownloads: hero.otherDownloads,
              otherDownloadsHref: hero.otherDownloadsHref,
            }}
          />
        </div>
        <HeroStage locale={locale} copy={stage} />
      </section>

      <LandingMobileSection locale={locale} copy={mobile} />
      <LandingCommunitySection locale={locale} copy={community} />
      <LandingAgentsSection locale={locale} copy={agents} />
      <LandingRemoteSection copy={remote} />
      <LandingDailyNotesSection locale={locale} copy={dailyNotes} />
      <LandingRolesSection locale={locale} copy={roles} />
      <LandingTeamSection locale={locale} copy={team} />
      <LandingSecuritySection copy={security} />
      <LandingCtaSection copy={cta} />
    </main>
  );
}

export default HomeExperience;
