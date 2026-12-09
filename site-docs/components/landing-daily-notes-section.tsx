import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingSectionHead } from './landing-section-head';
import { LandingTodayReplica } from './landing-today-replica';

export type DailyNotesSectionCopy = {
  eyebrow: string;
  title: string;
  body: string;
  docsLink: { href: string; label: string };
  pillars: readonly [
    { title: string; body: string },
    { title: string; body: string },
    { title: string; body: string },
  ];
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
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-notes-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
            <ul className="home-list">
              {copy.pillars.map((item) => (
                <li className="home-list__item" key={item.title}>
                  <span className="home-list__title">{item.title}</span>
                  <span className="home-list__body">{item.body}</span>
                </li>
              ))}
            </ul>
          </div>

          <LandingTodayReplica locale={locale} />
        </div>
      </div>
    </section>
  );
}

export default LandingDailyNotesSection;
