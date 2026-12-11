import { SiteAnchor } from '@site/components/site-anchor';

/** A landing section's words: one title and, at most, one link to the docs. */
export function LandingSectionHead({
  title,
  titleId,
  docsLink,
  align = 'center',
}: {
  title: string;
  titleId: string;
  docsLink?: { href: string; label: string };
  align?: 'left' | 'center';
}) {
  return (
    <header className={align === 'center' ? 'home-head home-head--center' : 'home-head'}>
      <h2 className="home-h2" id={titleId}>
        {title}
      </h2>
      {docsLink ? (
        <p className="home-docs-link">
          <SiteAnchor href={docsLink.href}>{docsLink.label}</SiteAnchor>
          <span aria-hidden="true">→</span>
        </p>
      ) : null}
    </header>
  );
}
