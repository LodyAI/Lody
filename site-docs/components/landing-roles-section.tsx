import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingRolesReplica } from './landing-roles-replica';
import { LandingSectionHead } from './landing-section-head';

export type RolesSectionCopy = {
  title: string;
  body: string;
  docsLink: { href: string; label: string };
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
              title={copy.title}
              titleId="home-roles-title"
              body={copy.body}
              docsLink={copy.docsLink}
            />
          </div>

          <LandingRolesReplica locale={locale} />
        </div>
      </div>
    </section>
  );
}

export default LandingRolesSection;
