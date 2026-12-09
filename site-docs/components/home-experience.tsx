'use client';

/**
 * The landing body: hero → single product screenshot → bespoke SVG/ASCII
 * capability sections → closing CTA.
 *
 * Ordinary document flow with free scroll. Visual effects are CSS (dot grids,
 * pre-baked radial glows, in-view CSS-animated SVGs) plus one small Canvas2D
 * ASCII mark in the hero; there is no WebGL, no backdrop blur and no scripted
 * demo. Only the opening product stage uses a localized Storybook screenshot.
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

/** The stage spans the content column, at most 1200 CSS px. */
const SHOWCASE_SIZES = '(min-width: 1305px) 1200px, 92vw';

export type HeroCopy = LandingCopy['hero'];

/**
 * One delegated, rAF-throttled pointer listener feeds `--glow-x/--glow-y` to the
 * `[data-glow]` element under the pointer. CSS paints a pre-baked radial
 * gradient there, so hover glow never runs a blur.
 */
function useHoverGlow(rootRef: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !window.matchMedia('(hover: hover)').matches) return undefined;
    let frame = 0;
    let pending: { el: HTMLElement; x: number; y: number } | null = null;
    const flush = () => {
      frame = 0;
      if (!pending) return;
      const { el, x, y } = pending;
      const rect = el.getBoundingClientRect();
      el.style.setProperty('--glow-x', `${x - rect.left}px`);
      el.style.setProperty('--glow-y', `${y - rect.top}px`);
    };
    const onMove = (event: PointerEvent) => {
      const el = (event.target as Element | null)?.closest<HTMLElement>('[data-glow]');
      if (!el) return;
      pending = { el, x: event.clientX, y: event.clientY };
      if (!frame) frame = requestAnimationFrame(flush);
    };
    root.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      root.removeEventListener('pointermove', onMove);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [rootRef]);
}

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

/** The current locale's screenshot only; the other theme's copy stays hidden and unfetched. */
function ProductStage({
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
    <section className="home-stage" aria-labelledby="home-stage-title">
      <div className="home-shell">
        <div className="home-stage__bar">
          <p className="home-label" id="home-stage-title">
            {copy.productDemo}
          </p>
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
        <ol className="home-stage__legend">
          {copy.legend.map((item) => (
            <li className="home-stage__legend-item" key={item.code}>
              <span className="home-stage__legend-copy">
                <span className="home-stage__legend-label">{item.label}</span>
                <span className="home-stage__legend-detail">{item.detail}</span>
              </span>
            </li>
          ))}
        </ol>
      </div>
    </section>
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
  useHoverGlow(mainRef);
  useInViewMarks(mainRef);

  return (
    <main id="main-content" ref={mainRef} className="home-main">
      <section className="home-hero" aria-labelledby="home-hero-title">
        <div className="home-hero__field" aria-hidden="true" />
        <div className="home-shell home-hero__inner">
          <div className="home-hero__copy">
            <p className="home-hero__eyebrow">{hero.eyebrow}</p>
            <h1 className="home-hero__title" id="home-hero-title">
              {hero.prefix}
              {hero.suffix ? (
                <>
                  <br />
                  <span className="home-hero__title-muted">{hero.suffix}</span>
                </>
              ) : null}
            </h1>
            <p className="home-hero__lead">{hero.lead}</p>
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
          <div className="home-hero__art" data-inview="">
            <OptionalEnhancement fallback={<span className="ascii-jellyfish__dots" />}>
              <AsciiJellyfish />
            </OptionalEnhancement>
          </div>
        </div>
      </section>

      <ProductStage locale={locale} copy={stage} />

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
