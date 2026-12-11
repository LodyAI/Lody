import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingSectionHead } from './landing-section-head';
import { LandingTodayReplica } from './landing-today-replica';

export type DailyNotesSectionCopy = {
  title: string;
  body: string;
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
    <section className="home-section home-notes" aria-labelledby="home-notes-title">
      <div className="home-shell">
        <div className="home-split home-split--reverse">
          <div className="home-notes__copy">
            <LandingSectionHead
              title={copy.title}
              titleId="home-notes-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
          </div>

          <LandingTodayReplica locale={locale} />
        </div>
      </div>
    </section>
  );
}

export default LandingDailyNotesSection;
