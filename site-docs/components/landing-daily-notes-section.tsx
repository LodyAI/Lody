import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingScene } from './landing-scene';
import { LandingTodayReplica } from './landing-today-replica';

export type DailyNotesSectionCopy = {
  title: string;
  docsLink: { href: string; label: string };
};

export function LandingDailyNotesSection({
  locale,
  copy,
}: {
  locale: ShowcaseLocale;
  copy: DailyNotesSectionCopy;
}) {
  return (
    <LandingScene
      name="notes"
      className="home-notes"
      title={copy.title}
      titleId="home-notes-title"
      docsLink={copy.docsLink}
      plate="bleed"
    >
      <LandingTodayReplica locale={locale} />
    </LandingScene>
  );
}

export default LandingDailyNotesSection;
