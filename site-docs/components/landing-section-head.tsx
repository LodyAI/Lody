import type { ReactNode } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';

/** Shared landing section heading: quiet sans eyebrow, display title, body, optional docs link. */
export function LandingSectionHead({
  eyebrow,
  title,
  titleId,
  body,
  docsLink,
  align = 'left',
  children,
}: {
  index?: string;
  eyebrow?: string;
  title: string;
  titleId: string;
  body: string;
  docsLink?: { href: string; label: string };
  align?: 'left' | 'center';
  children?: ReactNode;
}) {
  return (
    <header className={align === 'center' ? 'home-head home-head--center' : 'home-head'}>
      {eyebrow ? <p className="home-label">{eyebrow}</p> : null}
      <h2 className="home-h2" id={titleId}>
        {title}
      </h2>
      <p className="home-body">{body}</p>
      {docsLink ? (
        <p className="home-docs-link">
          <SiteAnchor href={docsLink.href}>{docsLink.label}</SiteAnchor>
          <span aria-hidden="true">→</span>
        </p>
      ) : null}
      {children}
    </header>
  );
}
