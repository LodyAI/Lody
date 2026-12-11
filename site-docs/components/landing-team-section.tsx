import { useState } from 'react';
import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingScene } from './landing-scene';
import { type TeamCollabTabId } from './landing-team-data';
import { LandingTeamReplica } from './landing-team-replica';

export type TeamPermissionTier = {
  tabId: TeamCollabTabId;
  level: string;
  scope: string;
  summary: string;
};

export type TeamSectionCopy = {
  title: string;
  docsLink: { href: string; label: string };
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
    <LandingScene
      name="team"
      className="home-team"
      title={copy.title}
      titleId="home-team-title"
      docsLink={copy.docsLink}
    >
      <LandingTeamReplica locale={locale} activeTab={activeTab} onTabChange={setActiveTab} />
    </LandingScene>
  );
}

export default LandingTeamSection;
