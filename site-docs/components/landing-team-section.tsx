import { useState } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingSectionHead } from './landing-section-head';
import { type TeamCollabTabId } from './landing-team-data';
import { LandingTeamReplica } from './landing-team-replica';

export type TeamPermissionTier = {
  tabId: TeamCollabTabId;
  level: string;
  scope: string;
  summary: string;
};

export type TeamSectionCopy = {
  eyebrow: string;
  title: string;
  body: string;
  docsLink: { href: string; label: string };
  compareLink: { href: string; label: string };
  tiers: readonly [TeamPermissionTier, TeamPermissionTier, TeamPermissionTier];
};

export function LandingTeamSection({
  locale,
  copy,
}: {
  locale: ShowcaseLocale;
  copy: TeamSectionCopy;
}) {
  const [activeTab, setActiveTab] = useState<TeamCollabTabId>('chat');

  return (
    <section className="home-section home-team" aria-labelledby="home-team-title">
      <div className="home-shell">
        <div className="home-split home-split--reverse">
          <div className="home-team__copy">
            <LandingSectionHead
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-team-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
            <p className="home-docs-link home-docs-link--secondary">
              <SiteAnchor href={copy.compareLink.href}>{copy.compareLink.label}</SiteAnchor>
              <span aria-hidden="true">→</span>
            </p>

            <ul className="home-tiers">
              {copy.tiers.map((tier) => {
                const active = activeTab === tier.tabId;
                return (
                  <li className="home-tiers__row" key={tier.tabId}>
                    <button
                      type="button"
                      className={`home-tiers__btn ${active ? 'home-tiers__btn--active' : ''}`}
                      aria-pressed={active}
                      onClick={() => setActiveTab(tier.tabId)}
                    >
                      <div className="home-tiers__top">
                        <span className="home-tiers__level">{tier.level}</span>
                        <span className="home-tiers__scope">{tier.scope}</span>
                      </div>
                      <p className="home-tiers__summary">{tier.summary}</p>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>

          <LandingTeamReplica locale={locale} activeTab={activeTab} onTabChange={setActiveTab} />
        </div>
      </div>
    </section>
  );
}

export default LandingTeamSection;
