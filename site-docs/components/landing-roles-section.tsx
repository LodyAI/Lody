import type { ShowcaseLocale } from '@site/lib/landing-showcase';
import { LandingRolesReplica } from './landing-roles-replica';
import { LandingScene } from './landing-scene';

export type RolesSectionCopy = {
  title: string;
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
    <LandingScene
      name="roles"
      className="home-roles"
      title={copy.title}
      titleId="home-roles-title"
      docsLink={copy.docsLink}
      plate="panel"
    >
      <LandingRolesReplica locale={locale} />
    </LandingScene>
  );
}

export default LandingRolesSection;
