import type { ReactNode } from 'react';
import { SiteAnchor } from '@site/components/site-anchor';

/** Shared landing section heading: mono index label, title, body, optional docs link. */
export function LandingSectionHead({
  index,
  eyebrow,
  title,
  titleId,
  body,
  docsLink,
  children,
}: {
  index: string;
  eyebrow?: string;
  title: string;
  titleId: string;
  body: string;
  docsLink?: { href: string; label: string };
  children?: ReactNode;
}) {
  return (
    <header className="home-head">
      <p className="home-label">
        <span className="home-label__index">{index}</span>
        {eyebrow ? <span>{eyebrow}</span> : null}
      </p>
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
