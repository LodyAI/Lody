import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingRolesReplica } from './landing-roles-replica';
import { LandingSectionHead } from './landing-section-head';

export type RolesSectionCopy = {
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

export function LandingRolesSection({
  locale,
  copy,
}: {
  locale: ShowcaseLocale;
  copy: RolesSectionCopy;
}) {
  return (
    <section className="home-section home-roles" aria-labelledby="home-roles-title">
      <div className="home-shell">
        <div className="home-split">
          <div className="home-roles__copy">
            <LandingSectionHead
              eyebrow={copy.eyebrow}
              title={copy.title}
              titleId="home-roles-title"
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

          <LandingRolesReplica locale={locale} />
        </div>
      </div>
    </section>
  );
}

export default LandingRolesSection;
