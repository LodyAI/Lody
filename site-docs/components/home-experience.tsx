'use client';

/**
 * The landing body: the hero scene (headline over one product screenshot with
 * the ASCII jellyfish behind it), then one scene per capability, then the
 * closing CTA.
 *
 * Every scene is a title over one visual. Scroll position drives transforms,
 * opacity and clip paths only (`landing-hero-scene.tsx`, `landing-scene.tsx`);
 * there is no WebGL, no backdrop blur and no scripted demo, and the one canvas
 * is the hero's Canvas2D ASCII mark.
 */

import { useEffect, useRef } from 'react';
import type { LandingLocale } from './landing';
import { LandingAgentsSection, type AgentsSectionCopy } from './landing-agents-section';
import { LandingCommunitySection, type CommunitySectionCopy } from './landing-community-section';
import type { LandingCopy } from './landing-copy';
import { LandingCtaSection, type LandingCtaCopy } from './landing-cta-section';
import {
  LandingDailyNotesSection,
  type DailyNotesSectionCopy,
} from './landing-daily-notes-section';
import { LandingHeroScene } from './landing-hero-scene';
import { LandingMobileSection, type MobileSectionCopy } from './landing-mobile-section';
import { LandingRemoteSection, type RemoteSectionCopy } from './landing-remote-section';
import { LandingRolesSection, type RolesSectionCopy } from './landing-roles-section';
import { useScrollScenes } from './landing-scene';
import { LandingSecuritySection, type SecuritySectionCopy } from './landing-security-section';
import { LandingTeamSection, type TeamSectionCopy } from './landing-team-section';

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
  hero: LandingCopy['hero'];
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
  useScrollScenes(mainRef);

  return (
    <main id="main-content" ref={mainRef} className="home-main">
      <LandingHeroScene locale={locale} hero={hero} stage={stage} />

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
